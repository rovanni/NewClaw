/**
 * S563 — o que os modelos locais mostraram ao usar os resultados guardados (24/12/2026)
 *
 * 1. `comando | findstr x` sem nenhuma linha voltava como "Command failed", e o `grep` equivalente como "Nenhum resultado
 *    encontrado.". A regra lia só a primeira palavra: `grep x f | python y.py` que falhava virava "nenhum resultado".
 * 2. `find` que lista arquivos e sai com 1 (pasta sem permissão) perdia a lista.
 * 3. `read_document` lia um `.js` por `strings`: linhas com menos de 20 caracteres sumiam.
 * 4. `findstr "a b"` procura cada palavra, não a frase, e nada dizia isso: a linha procurada sumia da saída.
 * 5. A síntese inventou um resultado de ferramenta, com o cabeçalho interno, e ele foi entregue como resposta.
 * 6. Um arquivo em UTF-16 (o `>` do Windows PowerShell) era lido como UTF-8: ilegível, sem busca, e estragado pela edição.
 * 7. Só a falha tinha código de saída: "terminou sem erro" era suposição do agente, e o juiz avisava que nada o confirmava.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's563-'));
process.env.WORKSPACE_DIR = pasta;

let passed = 0, failed = 0;
function assert(ok: boolean, nome: string, detalhe?: unknown): void {
    if (ok) { passed++; console.log(`  ✅ ${nome}`); return; }
    failed++; console.log(`  ❌ FALHOU: ${nome}`, detalhe ?? '');
}

async function main(): Promise<void> {
    const { ExecCommandTool, buscaQueDaOCodigo, comoOFindstrProcurou } = await import('../../tools/exec_command');
    const { ReadDocumentTool } = await import('../../tools/read_document');

    console.log('\n── 1. De quem é o código de saída');
    const casos: Array<[string, string]> = [
        ['grep x f', 'só ela'], ['find . -name x', 'só ela'], ['findstr /C:"a b" f.txt', 'só ela'], ['grep -E "a|b; c && d" f', 'só ela'],
        ['node y.js | findstr /V "a"', 'no fim'], ['cat f | /usr/bin/grep x', 'no fim'], ['cd pasta && grep x f', 'no fim'], ['grep -q x f && echo sim', 'no fim'],
        ['grep x f | python y.py', ''], ['grep x f; python y.py', ''], ['test -f x && grep y x', ''], ['node grep.js', ''], ['findstring x', ''], ['echo "| grep x"', ''],
    ];
    for (const [comando, esperado] of casos) assert(buscaQueDaOCodigo(comando) === esperado, `${comando} → ${esperado || 'não é de uma busca'}`, buscaQueDaOCodigo(comando));

    console.log('\n── 2. No processo real');
    const exec = new ExecCommandTool();
    const escreve = (nome: string, js: string): string => { fs.writeFileSync(path.join(pasta, nome), js); return `node ${nome}`; };
    const filtro = process.platform === 'win32' ? 'findstr' : 'grep';
    const linhas = escreve('linhas.js', "console.log('alfa'); console.log('beta');");
    const mudo = escreve('mudo.js', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(1));');
    const rodar = (command: string) => exec.execute({ command, cwd: pasta });
    const vazio = await rodar(`${linhas} | ${filtro} gama`);
    assert(vazio.success && vazio.output.startsWith('Nenhum resultado encontrado.'), 'filtro no fim que não achou nada: é resultado, não falha', vazio);
    const achou = await rodar(`${linhas} | ${filtro} beta`);
    assert(achou.success && /beta/.test(achou.output) && !/alfa/.test(achou.output), 'filtro que achou: só a linha', achou);
    const outro = await rodar(`${linhas} | ${mudo}`);
    assert(!outro.success && outro.exitCode === 1 && /não escreveu nada na saída/.test(outro.error ?? '') && !/Nenhum resultado/.test(`${outro.output}${outro.error}`), 'quem falhou não é uma busca: falha, dizendo que nada foi escrito', outro);
    const erroAntes = await rodar(`node nao-existe-s563.js | ${filtro} gama`);
    assert(!erroAntes.success && /nao-existe-s563/.test(`${erroAntes.output}${erroAntes.error}`), 'o programa antes do filtro falhou: o erro dele aparece', erroAntes);

    // Uma busca que achou e também não conseguiu abrir algo: `find` no Linux e no macOS; no Windows, o `find` escreve o cabeçalho.
    fs.mkdirSync(path.join(pasta, 'sub')); fs.writeFileSync(path.join(pasta, 'sub', 'achado-s563.txt'), 'nada');
    const achouComErro = process.platform === 'win32'
        ? await exec.execute({ command: '%SystemRoot%\\System32\\find.exe "gama" sub\\achado-s563.txt', shell: 'cmd', cwd: pasta })
        : await rodar('find sub nao-existe-s563 -name "achado*"');
    assert(achouComErro.success && /achado-s563/i.test(achouComErro.output) && /\[exit code: 1\]/.test(achouComErro.output), 'o que a busca listou não some, e o código 1 é dito', achouComErro);
    const naoAbriu = await rodar(process.platform === 'win32' ? 'findstr gama nao-existe-s563.txt' : 'find nao-existe-s563 -name x');
    assert(!naoAbriu.success && /nao-existe-s563/.test(`${naoAbriu.output}${naoAbriu.error}`), 'a busca que só devolveu erro é falha, com o erro', naoAbriu);

    console.log('\n── 3. Um arquivo de texto é lido inteiro, qualquer que seja a extensão');
    const leitor = new ReadDocumentTool();
    fs.writeFileSync(path.join(pasta, 'curto.js'), 'const a = 1;\nif (a) {\n  b();\n}\n');
    const js = await leitor.execute({ filename: 'curto.js' });
    assert(js.success && js.output === 'const a = 1;\nif (a) {\n  b();\n}\n', 'linhas curtas não somem', js);
    fs.writeFileSync(path.join(pasta, 'LEIAME'), 'ação');
    assert((await leitor.execute({ filename: 'LEIAME' })).output === 'ação', 'sem extensão também');
    fs.writeFileSync(path.join(pasta, 'dados.bin'), Buffer.from([1, 0, 2, 0, 255]));
    const bin = await leitor.execute({ filename: 'dados.bin' });
    assert(!bin.success && !bin.output, 'binário não passa por texto', bin);

    console.log('\n── 4. Como o findstr procurou');
    const nota = comoOFindstrProcurou('node y.js | findstr /V /I "nada a relatar"');
    assert(nota === '[o findstr procurou cada palavra separada: "nada", "a", "relatar". Para procurar a frase inteira: /C:"nada a relatar"]', 'a frase sem /C: é dita', nota);
    for (const c of ['findstr /C:"a b" f', 'findstr /V /C:"a b" "pasta com espaço.txt"', 'findstr alfa f', 'findstr "alfa" f', 'findstr /G:lista.txt "a b.txt"', 'node findstr.js "a b"', 'grep "a b" f']) assert(comoOFindstrProcurou(c) === '', `sem nota: ${c}`, comoOFindstrProcurou(c));
    assert(comoOFindstrProcurou('findstr "a b" f && C:\\Windows\\System32\\findstr.exe /S "c d" *.txt').split('\n').length === 2, 'uma nota por busca');
    if (process.platform === 'win32') {
        const frase = escreve('frase.js', "console.log('bloco 1: nada a relatar'); console.log('bloco 2: lacre a trocar');");
        const semC = await rodar(`${frase} | findstr /V "nada a relatar"`);
        assert(semC.success && !/bloco 2/.test(semC.output) && /cada palavra separada/.test(semC.output), 'a linha que o findstr escondeu: o motivo vai junto', semC);
        const comC = await rodar(`${frase} | findstr /V /C:"nada a relatar"`);
        assert(comC.success && /bloco 2/.test(comC.output) && !/bloco 1|separada/.test(comC.output), 'com /C: ela aparece', comC);
    }

    console.log('\n── 5. Resultado inventado não é resposta');
    const { cabecalhoDoResultado, ehMensagemInterna } = await import('../../shared/protocolJson');
    const { extractText } = await import('../../shared/extractText');
    const inventado = `${cabecalhoDoResultado(4, 4, 'read_document')}\nChamada: {"filename":"relatorio.txt"}\nSeção 1081: movimentação comum.`;
    assert(ehMensagemInterna(inventado) && !extractText(inventado).includes('Seção 1081'), 'o resultado que o modelo escreveu não sai como resposta', extractText(inventado));
    assert(ehMensagemInterna(cabecalhoDoResultado(1, 2, 'exec_command', true)), 'nem o de uma falha');
    for (const r of ['O [Resultado 1 de 2 — exec_command] mostra 3 itens.', '[Resultado parcial] 3 de 4 itens conferidos', 'Resultado 1 de 2: aprovado']) assert(!ehMensagemInterna(r) && extractText(r) === r, `é resposta: ${r}`, extractText(r));

    console.log('\n── 6. Arquivo em UTF-16 (o que `>` grava no Windows PowerShell)');
    const { ReadTool } = await import('../../tools/read_tool');
    const { EditTool } = await import('../../tools/edit_tool');
    const { WriteTool } = await import('../../tools/write_tool');
    const { lerArquivoDeTexto, gravarArquivoDeTexto } = await import('../../shared/arquivoDeTexto');
    const relato = 'bloco 1: conferido, nada a relatar\nbloco 2: lacre rompido na seção 7 🔧\nbloco 3: conferido, nada a relatar\n';
    const read = new ReadTool(), edit = new EditTool(), write = new WriteTool();
    for (const codificacao of ['utf-16le', 'utf-16be'] as const) {
        const nome = `relato-${codificacao}.log`, caminho = path.join(pasta, nome);
        gravarArquivoDeTexto(caminho, relato, codificacao);
        assert(fs.readFileSync(caminho).subarray(0, 2).toString('hex') === (codificacao === 'utf-16le' ? 'fffe' : 'feff') && fs.statSync(caminho).size === 2 + relato.length * 2, `${codificacao}: gravado com a marca`);
        const lido = await read.execute({ path: nome });
        assert(lido.output.endsWith(relato) && !lido.output.includes('\u0000'), `${codificacao}: o read devolve o texto`, lido.output.slice(0, 200));
        const busca = await leitor.execute({ filename: nome, sem: 'nada a relatar' });
        assert(/^\[1 trecho/.test(busca.output) && busca.output.includes('bloco 2: lacre rompido na seção 7 🔧'), `${codificacao}: a busca acha a linha`, busca.output.slice(0, 200));
        await edit.execute({ path: nome, startLine: 1, endLine: 1, content: 'bloco 1: trocado' });
        await edit.execute({ path: nome, oldText: 'rompido', newText: 'refeito' });
        await edit.execute({ path: nome, append: true, content: 'fim: ação' });
        const depois = lerArquivoDeTexto(caminho);
        assert(depois.codificacao === codificacao && depois.texto === relato.replace('bloco 1: conferido, nada a relatar', 'bloco 1: trocado').replace('rompido', 'refeito') + '\nfim: ação', `${codificacao}: editar não estraga o arquivo nem muda a codificação`, depois);
        fs.copyFileSync(caminho, path.join(pasta, `sem-extensao-${codificacao}`));
        assert((await leitor.execute({ filename: `sem-extensao-${codificacao}` })).output.includes('lacre refeito na seção 7'), `${codificacao}: outra extensão também é texto`);
        const mesmo = await write.execute({ path: nome, content: 'x'.repeat(Math.ceil(depois.texto.length * 0.7)) });
        assert(mesmo.success, `${codificacao}: a trava de sobrescrita compara letras, não bytes`, mesmo.error);
    }
    fs.writeFileSync(path.join(pasta, 'comum.txt'), '\uFEFFação\n');
    await edit.execute({ path: 'comum.txt', oldText: 'ação', newText: 'feição' });
    assert(fs.readFileSync(path.join(pasta, 'comum.txt'), 'utf-8') === '\uFEFFfeição\n', 'UTF-8 segue como era, com a marca dele');
    if (process.platform === 'win32') {
        const gravado = await rodar('powershell -NoProfile -Command "node linhas.js > saida-ps.log"');
        const real = await leitor.execute({ filename: 'saida-ps.log', sem: 'alfa' });
        assert(gravado.success && /^\[1 trecho/.test(real.output) && real.output.includes('beta'), 'o arquivo que o PowerShell desta máquina gravou', { gravado, real });
    }

    console.log('\n── 7. O comando que terminou bem também diz que terminou');
    const { toolResultForModel, resultadoNoRastro } = await import('../../loop/agentLoopTypes');
    const { AgentLoop } = await import('../../loop/AgentLoop');
    const { GoalExecutionLoop } = await import('../../loop/GoalExecutionLoop');
    const bem = await rodar(linhas);
    assert(bem.exitCode === 0 && !/exit code/.test(bem.output), 'o código é um campo: quem usa a saída como dado não o recebe no texto', bem);
    assert(toolResultForModel(bem).endsWith('beta\n[exit code: 0]'), 'o agente o vê no fim', toolResultForModel(bem));
    const calado = await rodar(escreve('calado.js', ''));
    assert(calado.output === '' && toolResultForModel(calado) === '[exit code: 0]', 'comando sem saída: o agente vê que terminou', calado);
    assert(vazio.exitCode === 1 && toolResultForModel(vazio) === vazio.output, 'busca que não achou nada não vira código 0', vazio);
    assert(toolResultForModel({ success: true, output: 'x' }) === 'x' && toolResultForModel({ success: false, output: 'x', exitCode: 0 }) === 'x', 'sem código, ou numa falha, nada é acrescentado');
    const rastro = { steps: [{ type: 'tool_call', data: { tool: 'exec_command', input: { command: 'x' } } }, { type: 'tool_result', data: resultadoNoRastro('exec_command', calado) }] };
    const evidencias = (AgentLoop as unknown as { evidencesFromTrace(t: unknown): Array<{ tool: string; output: string }> }).evidencesFromTrace(rastro);
    assert(evidencias.length === 1 && evidencias[0].output === '[exit code: 0]', 'o juiz da resposta também vê', evidencias);
    const tentativa = { id: 'a', planStepId: 's1', toolName: 'exec_command', args: { command: 'node x.js' }, result: 'success', output: 'feito', executedAt: 1, durationMs: 1 };
    const goal = (extra: Record<string, unknown>) => ({ id: 'g', sessionKey: 'web:u', currentPlan: [{ id: 's1', description: 'rodar', status: 'completed', toolName: 'exec_command' }, { id: 's2', description: 'responder', status: 'pending' }], attempts: [{ ...tentativa, ...extra }] }) as never;
    const estado = { saidasCompletas: new Map() } as never;
    const doJuiz = (extra: Record<string, unknown>) => GoalExecutionLoop.resultadosParaOJuiz(goal(extra), estado, 10_000).ferramentas;
    assert(doJuiz({ exitCode: 0 }).includes('[exit code: 0]: feito') && !doJuiz({}).includes('exit code'), 'o juiz do objetivo vê; sem registro, nada é dito', doJuiz({ exitCode: 0 }));
    const daEtapa = (extra: Record<string, unknown>) => GoalExecutionLoop.secaoDoPlanoParaEtapa(goal(extra), { id: 's2', description: 'responder', status: 'pending' } as never, estado, 10_000);
    assert(daEtapa({ exitCode: 0 }).includes('[exit code: 0]') && !daEtapa({}).includes('exit code'), 'a etapa seguinte vê', daEtapa({ exitCode: 0 }));
    const aprovada = GoalExecutionLoop.fatosDaEtapa(goal({ acaoAprovada: true, exitCode: 0 }), { ...tentativa, id: 'b', toolName: 'agentloop' } as never);
    assert(aprovada.acoesAprovadas?.[0].saida === 'feito\n[exit code: 0]', 'o juiz do passo vê o da ação aprovada', aprovada);

    fs.rmSync(pasta, { recursive: true, force: true });
    console.log(`\nS563: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
