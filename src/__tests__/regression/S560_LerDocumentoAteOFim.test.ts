/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S560
 * read_document lê um documento longo até o fim, e a conversa lida tem tudo o que já foi registrado.
 *
 * ORIGEM (24/12/2026, bateria do PR 4 em quatro modelos locais): a resposta estava na última linha de um .txt de 138 mil
 * caracteres. O modelo pediu páginas diferentes três vezes e recebeu sempre os mesmos 50 mil primeiros caracteres: `pages` era
 * ignorado calado em arquivo de texto, e nada permitia ler o resto. O contexto encheu com texto repetido e o agente foi mandado
 * parar. A mesma falha existia nos outros caminhos: pdfminer e OCR ignoravam `pages`, e o OCR lia só 10 páginas sem dizer.
 * Na mesma bateria, uma mensagem registrada no mesmo instante da montagem do contexto ficava fora da conversa, sem aviso: a
 * leitura abria o arquivo antes de a gravação chegar a ele. E, com o documento lido até o fim, a resposta final ainda dizia que não
 * o viu: quando os resultados não cabem inteiros, o corte guardava só o começo de cada um.
 *
 * REGRESSÃO SE: o fim de um documento longo ficar inalcançável; um parâmetro ou uma página for ignorado sem a saída dizer; a
 * conversa for lida sem as mensagens já registradas; ou o corte de um resultado voltar a perder o fim dele.
 *
 * Execução: npx ts-node src/__tests__/regression/S560_LerDocumentoAteOFim.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ReadDocumentTool } from '../../tools/read_document';
import { SessionTranscript } from '../../session/SessionTranscript';
import { AgentLoop } from '../../loop/AgentLoop';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { comecoEFim, mensagemNoLimite } from '../../shared/orcamentoDeTexto';
import { resolvePython3Runtime, defaultPython3Candidates, runPython3Import } from '../../utils/crossPlatform';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s560-'));
const ler = (args: Record<string, unknown>) => new ReadDocumentTool().execute(args);
const frase = (n: number) => `Pagina ${n} do documento ficticio de teste, com texto bastante para a extracao: marca M${n}F.`;

/** PDF mínimo e válido: cada item é uma página, com as suas linhas. */
function pdf(textos: string[][], fonte = 11): Buffer {
    const paginas = textos.length;
    const objetos = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: paginas }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${paginas} >>`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    for (let i = 0; i < paginas; i++) {
        const c = `BT /F1 ${fonte} Tf ${fonte * 1.25} TL 30 770 Td ${textos[i].map(l => `(${l}) Tj T*`).join(' ')} ET`;
        objetos.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
    }
    let s = '%PDF-1.4\n';
    const offsets: number[] = [];
    objetos.forEach((o, i) => { offsets.push(s.length); s += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = s.length;
    s += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n` + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
    return Buffer.from(s + `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

/** PDF de uma página que é só uma imagem JPEG, como um documento escaneado. */
function pdfDeImagem(jpg: Buffer, largura: number, altura: number): Buffer {
    const c = 'q 612 0 0 792 0 0 cm /I Do Q';
    return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`
        + `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length ${c.length} >>\nstream\n${c}\nendstream\nendobj\n`
        + `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${largura} /Height ${altura} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, 'latin1'),
    jpg, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF\n', 'latin1')]);
}

const roda = (cmd: string, args: string[]): string | null => { try { return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { return null; } };
const existe = (cmd: string) => { try { execFileSync(cmd, ['-v'], { stdio: 'ignore', windowsHide: true }); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; } };

/** Segue os avisos de corte até o fim, como o modelo faria, e devolve o texto remontado. */
async function lerTudo(filename: string): Promise<{ texto: string; chamadas: number; ultima: string }> {
    let texto = '', inicio = 0, chamadas = 0, saida = '';
    for (; chamadas < 50;) {
        const r = await ler({ filename, ...(inicio ? { start_char: inicio } : {}) });
        chamadas++;
        saida = r.output;
        const corpo = saida.replace(/^\[a partir do caractere \d+ de \d+\]\n/, '');
        const corte = /\n\[corte do sistema: [^\]]*start_char=(\d+)[^\]]*\]$/.exec(corpo);
        texto += corte ? corpo.slice(0, corte.index) : corpo;
        if (!r.success || !corte) break;
        inicio = Number(corte[1]);
    }
    return { texto, chamadas, ultima: saida };
}

async function main(): Promise<void> {
    console.log('\n=== S560-1 — um texto longo é lido até o fim, sem perder nem repetir ===');
    const longo = Array.from({ length: 1500 }, (_, i) => `Seção ${i}: movimentação comum do depósito fictício, sem ocorrências a relatar.`).join('\n') + '\nCÓDIGO: VERBENA-9034\n';
    const arquivo = path.join(PASTA, 'relatorio.txt');
    fs.writeFileSync(arquivo, longo);
    {
        const t = await lerTudo(arquivo);
        assert(t.texto === longo, `seguindo o aviso, o documento é remontado igual ao original em ${t.chamadas} leituras`, { lido: t.texto.length, original: longo.length });
        assert(t.chamadas >= 2 && t.ultima.length <= 50_000 && t.ultima.includes('VERBENA-9034'), 'a última leitura traz o fim');
        const p = await ler({ filename: arquivo });
        assert(p.output.length <= 50_000 && new RegExp(`\\d+ de ${longo.length} caracteres mostrados`).test(p.output), 'a primeira diz quanto mostrou do total', p.output.slice(-200));
        const meio = await ler({ filename: arquivo, start_char: 1000 });
        assert(new RegExp(`\\d+ de ${longo.length} caracteres mostrados`).test(meio.output) && meio.output.length <= 50_000, 'nas seguintes, o total ainda é o do documento, não o do que falta', meio.output.slice(-200));
        const fim = await ler({ filename: arquivo, start_char: longo.length - 60 });
        assert(fim.success && fim.output === `[a partir do caractere ${longo.length - 60} de ${longo.length}]\n${longo.slice(-60)}`, 'dá para ir direto ao fim, e a saída diz de onde começou', fim.output);
        const semLinhas = path.join(PASTA, 'uma-linha.json');
        fs.writeFileSync(semLinhas, 'x'.repeat(120_000) + 'FIM');
        assert((await lerTudo(semLinhas)).texto === 'x'.repeat(120_000) + 'FIM', 'também sem nenhuma quebra de linha');
    }

    console.log('\n=== S560-2 — o que não se aplica é dito, nunca ignorado calado ===');
    {
        const r = await ler({ filename: arquivo, pages: '99-100' });
        assert(r.success && /^\[pages="99-100" não foi aplicado: [^\]]*start_char\]\n/.test(r.output) && r.output.length <= 50_000, 'pages em arquivo de texto', r.output.slice(0, 200));
        for (const errado of [longo.length, longo.length + 5]) {
            const alem = await ler({ filename: arquivo, start_char: errado });
            assert(!alem.success && String(alem.error).includes(`${longo.length} caracteres`), `start_char=${errado} além do fim: erro com o tamanho`, alem);
        }
        for (const ruim of [-1, 1.5, 'meio']) assert((await ler({ filename: arquivo, start_char: ruim })).success === false, `start_char=${JSON.stringify(ruim)}: recusado`);
        assert((await ler({ filename: arquivo, start_char: '100' })).output.startsWith('[a partir do caractere 100 de '), 'número em texto é aceito');
        const vazio = path.join(PASTA, 'vazio.txt');
        fs.writeFileSync(vazio, '');
        assert((await ler({ filename: vazio })).success, 'arquivo vazio continua sendo lido');
    }

    console.log('\n=== S560-3 — páginas de PDF, em cada caminho de extração ===');
    const doc = path.join(PASTA, 'doze paginas.pdf');
    fs.writeFileSync(doc, pdf(Array.from({ length: 12 }, (_, i) => [frase(i + 1)])));
    const so = (s: string, ...ns: number[]) => Array.from({ length: 12 }, (_, i) => i + 1).every(n => s.includes(`M${n}F`) === ns.includes(n));
    const py = await resolvePython3Runtime(defaultPython3Candidates());
    const temPdfminer = !!py && await runPython3Import(py, 'pdfminer');
    if (existe('pdftotext')) {
        const r = await ler({ filename: doc, pages: '5-6' });
        assert(r.output.includes('pdftotext') && so(r.output, 5, 6), 'pdftotext: só as páginas pedidas', r);
        const ruim = await ler({ filename: doc, pages: '6-5' });
        assert(ruim.output.includes('[pages="6-5" não foi aplicado') && so(ruim.output, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12), 'intervalo ao contrário: diz e lê tudo', ruim.output.slice(0, 200));
    } else console.log('  ⏭️ sem pdftotext nesta máquina');
    {
        const caminho = process.env.PATH ?? '';
        process.env.PATH = caminho.split(path.delimiter).filter(d => !['pdftotext', 'pdftotext.exe'].some(f => fs.existsSync(path.join(d, f)))).join(path.delimiter);
        try {
            const aindaTem = temPdfminer && !!(await resolvePython3Runtime(defaultPython3Candidates()));
            if (aindaTem && !existe('pdftotext')) {
                const r = await ler({ filename: doc, pages: '5-6' });
                assert(r.output.includes('pdfminer') && so(r.output, 5, 6), 'pdfminer: só as páginas pedidas', r);
                assert(so((await ler({ filename: doc })).output, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12), 'pdfminer sem pages: todas');
            } else console.log('  ⏭️ pdfminer não pode ser isolado do pdftotext nesta máquina');
        } finally { process.env.PATH = caminho; }
    }
    if (existe('pdftoppm') && /\bpor\b/.test(roda('tesseract', ['--list-langs']) ?? '')) {
        const ocr = async (paginas?: { de: number; ate: number }, inicio = 0) => {
            const t = new ReadDocumentTool() as any;
            const leitura = { inicio, avisos: [] as string[], ...(paginas ? { paginas } : {}) };
            const lido = await t.pdfOcr(doc, leitura) as { success: boolean; output: string };
            const r = t.formatOutput(lido.output, doc, 'tesseract-ocr', leitura) as { success: boolean; output: string; error?: string };
            return { lido, ...r };
        };
        const tudo = await ocr();
        assert(tudo.output.includes('[OCR das páginas 1 a 10; o documento continua — para ler as seguintes, use pages="11-20"]') && so(tudo.output, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10), 'OCR: lê 10 páginas e diz como ler as outras', tudo.output.slice(0, 300));
        const resto = await ocr({ de: 11, ate: 20 });
        assert(so(resto.output, 11, 12) && !resto.output.includes('o documento continua'), 'OCR: as seguintes, sem aviso de continuação', resto.output.slice(0, 300));
        const alem = await ocr(undefined, 90_000);
        assert(alem.lido.success && !alem.success && /o documento continua/.test(String(alem.error)) && /passa do fim: o texto lido/.test(String(alem.error)), 'OCR parcial e start_char além: o erro diz que faltam páginas, e o OCR não conta como falha', alem.error);
        // Pela ferramenta inteira, com um PDF que é só a imagem da página.
        const base = path.join(PASTA, 'pagina');
        execFileSync('pdftoppm', ['-jpeg', '-r', '100', '-f', '1', '-l', '1', doc, base], { stdio: 'ignore', windowsHide: true });
        const jpg = fs.readFileSync(path.join(PASTA, fs.readdirSync(PASTA).find(f => f.startsWith('pagina') && f.endsWith('.jpg'))!));
        const escaneado = path.join(PASTA, 'escaneado.pdf');
        fs.writeFileSync(escaneado, pdfDeImagem(jpg, 850, 1100));
        const lido = await ler({ filename: escaneado });
        assert(lido.success && lido.output.includes('tesseract-ocr') && lido.output.includes('M1F'), 'PDF escaneado: lido pelo OCR', lido);
        const fora = await ler({ filename: escaneado, start_char: 130_000 });
        assert(!fora.success && String(fora.error).includes(`o texto lido deste documento tem ${lido.output.split(':\n\n').slice(1).join(':\n\n').length} caracteres`), 'PDF escaneado e start_char além do fim: o erro certo, nunca a extração bruta do arquivo', fora);
    } else console.log('  ⏭️ sem pdftoppm e tesseract em português nesta máquina');
    {
        const r = await ler({ filename: doc, pages: '90' });
        assert(!r.success && /Nenhum texto extraído das páginas 90 a 90/.test(String(r.error)), 'página que não existe: erro, nunca outro trecho do arquivo', r);
    }
    if (existe('pdftotext')) {
        const curto = path.join(PASTA, 'curto.pdf');
        fs.writeFileSync(curto, pdf([[frase(1)], ['Capitulo 2']]));
        const r = await ler({ filename: curto, pages: '2' });
        assert(r.success && r.output.includes('Capitulo 2') && !r.output.includes('M1F') && /\[só 10 caracteres de texto nestas páginas; .*Tentativas: pdftotext — .*OCR/.test(r.output), 'página com pouco texto: o que há nela, dizendo o que mais foi tentado', r);
        const alemDaPagina = await ler({ filename: doc, pages: '2-3', start_char: 5000 });
        assert(!alemDaPagina.success && /o texto das páginas 2 a 3 tem \d+ caracteres/.test(String(alemDaPagina.error)), 'start_char além das páginas pedidas: o tamanho é o delas, não o do documento', alemDaPagina.error);
        const denso = path.join(PASTA, 'denso.pdf');
        fs.writeFileSync(denso, pdf(['CAPA', 'MEIO', 'FINAL'].map(n => Array.from({ length: 150 }, (_, i) => `${n}-${i}. ${'texto comum '.repeat(14)}`)), 4));
        const p1 = await ler({ filename: denso, pages: '2-3' });
        const pedido = /start_char=(\d+) e o mesmo pages="2-3"/.exec(p1.output);
        assert(!!pedido && p1.output.includes('MEIO-0.') && !p1.output.includes('CAPA'), 'páginas que não cabem: o aviso manda repetir as mesmas páginas', p1.output.slice(-250));
        const p2 = await ler({ filename: denso, pages: '2-3', start_char: Number(pedido?.[1]) });
        assert(p2.output.includes('FINAL-149.') && !p2.output.includes('CAPA'), 'e a continuação chega ao fim delas', p2.output.slice(-250));
    }

    console.log('\n=== S560-4 — a conversa lida tem tudo o que já foi registrado ===');
    {
        const t = new SessionTranscript(PASTA, 's560');
        await t.init();
        // A fila de gravação ocupada por um instante: a leitura tem de esperar por ela, e não só pelo que já está no stream.
        (t as unknown as { writeMutex: Promise<void> }).writeMutex = new Promise(ok => setTimeout(ok, 100));
        const pendentes = Array.from({ length: 30 }, (_, i) => t.appendAsync('user', `fala ${i} ${'texto '.repeat(400)}`));
        const lidas = (await t.getSinceCheckpoint()).entries;
        assert(lidas.length === 30 && lidas.every((e, i) => e.content.startsWith(`fala ${i} `)), `as 30 mensagens recém-registradas, em ordem (${lidas.length})`);
        await Promise.all(pendentes);
        t.append('assistant', 'última');
        assert((await t.getTail(1))[0]?.content === 'última', 'e a registrada um instante antes');
        const fechando = t.close();
        const durante = Promise.all([t.replay(), new Promise(ok => setImmediate(ok)).then(() => t.replay()), new Promise(ok => setTimeout(ok, 1)).then(() => t.replay())]);
        assert((await durante).every(l => l.length === 31), 'enquanto fecha, a leitura não perde nada nem quebra o fechamento');
        await fechando;
        assert((await t.replay()).length === 31, 'depois de fechada, a leitura continua funcionando');
        const u = new SessionTranscript(PASTA, 's560-fim');
        await u.init();
        u.append('user', 'oi');
        await u.flush();
        (u as unknown as { writeStream: fs.WriteStream }).writeStream.end();
        assert((await u.replay()).length === 1, 'com o arquivo já encerrado, a leitura não tenta escrever nele');
        (u as unknown as { writeMutex: Promise<void> }).writeMutex = Promise.reject(new Error('disco cheio'));
        assert((await u.replay()).length === 1, 'uma gravação que falhou não impede a leitura');
    }

    console.log('\n=== S560-5 — um resultado que não cabe inteiro guarda o começo e o fim ===');
    {
        const saida = `INICIO-DO-RESULTADO ${'linha comum '.repeat(5000)} ERRO-FINAL-9034`;
        const pontas = (t: string) => t.includes('INICIO-DO-RESULTADO') && t.includes('ERRO-FINAL-9034') && t.includes('trecho do meio omitido');
        const [r] = (AgentLoop as any).resultadosQueCabem([{ ferramenta: 'read_document', resultado: saida }], 6000) as Array<{ resultado: string }>;
        assert(pontas(r.resultado) && r.resultado.includes(`de ${saida.length} caracteres`) && JSON.stringify([r]).length <= 6000, 'na resposta final, dentro do orçamento e com o tamanho original', r.resultado.slice(-200));
        const goal: any = { planGeneration: 0, currentPlan: [
            { id: 's1', description: 'rodar', toolName: 'exec_command', status: 'completed', fallbackSteps: [] }, { id: 's2', description: 'responder', status: 'pending', fallbackSteps: [] }],
        attempts: [{ id: 'a1', planStepId: 's1', toolName: 'exec_command', args: { command: 'conferir' }, result: 'success', output: saida, durationMs: 1, executedAt: 1, planGeneration: 0 }] };
        const estado: any = { saidasCompletas: new Map([['0:s1', saida]]) };
        const etapa = GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, goal.currentPlan[1], estado, 6000);
        assert(pontas(etapa) && etapa.length <= 6000, 'na etapa seguinte do objetivo', etapa.slice(-300));
        const juiz = GoalExecutionLoop.resultadosParaOJuiz(goal, estado, 6000);
        assert(pontas(juiz.ferramentas), 'e no juiz de conclusão', juiz.ferramentas.slice(-300));
        assert([0, 5, 60, 500, 70_000].every(n => comecoEFim(saida, n).length <= Math.max(n, 0)), 'nunca passa do limite');
        assert(comecoEFim('curto', 5) === 'curto' && mensagemNoLimite(saida, 500).length <= 500 && /omitido — \d+ de \d+ caracteres mostrados/.test(mensagemNoLimite(saida, 500)), 'o que cabe fica intacto, e a mensagem da conversa segue igual');
    }

    fs.rmSync(PASTA, { recursive: true, force: true });
    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S560 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(err => { console.error('S560 erro inesperado:', err); process.exit(1); });
