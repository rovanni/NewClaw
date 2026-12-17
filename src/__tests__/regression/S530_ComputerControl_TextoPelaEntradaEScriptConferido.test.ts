/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S530
 * computer_control: o texto digitado vai ao PowerShell pela entrada padrão, o script .ps1 é conferido antes de
 * cada execução, falha do script é falha da ferramenta e a descrição não promete verificação que não existe.
 *
 * ORIGEM (17/12/2026): o computer_control entrou na main (4af798b) com quatro defeitos achados na revisão:
 *  - `type` mandava o texto como argumento `-Text` do powershell.exe — a linha de comando de um processo é legível
 *    por qualquer outro processo da máquina, então `secret: true` escondia a senha do resultado, mas não do sistema;
 *  - o script ia para `%TEMP%\newclaw-cc\input.ps1`, gravado só se não existisse: depois de uma atualização do código
 *    rodava a versão velha, e qualquer programa podia trocar o arquivo;
 *  - ação desconhecida e erro dentro do script saíam com código 0 (`cursor_pos` nem olhava o código);
 *  - a descrição dizia "toda ação de navegador é verificada por screenshot/URL antes de reportar sucesso" — não é.
 *
 * REGRESSÃO SE: o texto de `type` aparecer nos argumentos do processo ou não chegar pela entrada; o script adulterado
 * não for regravado; acentos se perderem no caminho; ação desconhecida sair com 0; `cursor_pos` com código ≠ 0 virar
 * sucesso; a descrição voltar a prometer verificação.
 *
 * As partes que dependem do Windows (a ferramenta só opera a área de trabalho nele) rodam só no Windows; o CI roda
 * nos dois sistemas.
 *
 * Execução: npx ts-node src/__tests__/regression/S530_ComputerControl_TextoPelaEntradaEScriptConferido.test.ts
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ComputerControlTool, psScriptPath, runPowerShell } from '../../tools/computer_control';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  OK ${m}`); passed++; } else { console.error(`  FALHOU: ${m}`, d ?? ''); failed++; }
}

const E_WINDOWS = process.platform === 'win32';

interface Chamada { arquivo: string; args: string[]; entrada: string }

/** Troca o execFile por um falso que registra argumentos e entrada e responde `resposta`. */
function execFileFalso(resposta: { code: number; out?: string; err?: string }): { chamadas: Chamada[]; restaurar: () => void } {
    // O módulo real (não o espelho do `import * as`, que só tem getters): é nele que o computer_control lê execFile.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cp = require('child_process') as Record<string, unknown>;
    const original = cp.execFile;
    const chamadas: Chamada[] = [];
    cp.execFile = ((arquivo: string, args: string[], _op: unknown, cb: (e: unknown, so: string, se: string) => void) => {
        const chamada: Chamada = { arquivo, args: [...args], entrada: '' };
        chamadas.push(chamada);
        const stdin = {
            on: () => stdin,
            end: (dado?: string) => {
                chamada.entrada = dado ?? '';
                setImmediate(() => {
                    const erro = resposta.code === 0 ? null : Object.assign(new Error('falhou'), { code: resposta.code });
                    cb(erro, resposta.out ?? '', resposta.err ?? '');
                });
            },
        };
        return { stdin };
    }) as unknown;
    return { chamadas, restaurar: () => { cp.execFile = original; } };
}

async function main(): Promise<void> {
    console.log('\n=== S530-1 — a descrição não promete verificação que o código não faz ===');
    {
        const d = new ComputerControlTool().description;
        assert(!/verificad/i.test(d), 'sem "verificada por screenshot/URL"', d);
        assert(/não confirma/i.test(d), 'diz que o resultado não confirma o efeito', d);
    }

    console.log('\n=== S530-2 — o script é conferido e regravado a cada chamada, numa pasta do processo ===');
    {
        const arquivo = psScriptPath();
        const conteudo = fs.readFileSync(arquivo, 'utf8');
        assert(conteudo.includes("'eco-entrada'") && conteudo.includes('Read-TextoDaEntrada'), 'o arquivo tem o script atual');
        assert(path.basename(path.dirname(arquivo)) !== 'newclaw-cc', 'pasta não é mais o nome fixo newclaw-cc', arquivo);
        assert(path.dirname(path.dirname(arquivo)) === path.resolve(os.tmpdir()), 'pasta fica no temporário do sistema', arquivo);

        fs.writeFileSync(arquivo, "Write-Output 'adulterado'", 'utf8');
        const deNovo = psScriptPath();
        assert(deNovo === arquivo, 'mesmo caminho na segunda chamada', deNovo);
        assert(fs.readFileSync(deNovo, 'utf8') === conteudo, 'arquivo adulterado foi regravado com o script original');

        fs.rmSync(path.dirname(arquivo), { recursive: true, force: true });
        const recriado = psScriptPath();
        assert(fs.existsSync(recriado) && fs.readFileSync(recriado, 'utf8') === conteudo, 'pasta apagada é recriada com o script');
        const sobras = fs.readdirSync(path.dirname(recriado)).filter((n) => n !== 'input.ps1');
        assert(sobras.length === 0, 'a troca do arquivo não deixa .tmp para trás', sobras);
    }

    console.log('\n=== S530-3 — runPowerShell manda o texto pela entrada, nunca nos argumentos ===');
    {
        const f = execFileFalso({ code: 0, out: 'ok' });
        try { await runPowerShell(['-Action', 'type'], 'senha-S530-ç'); } finally { f.restaurar(); }
        const c = f.chamadas[0];
        assert(!!c && c.arquivo === 'powershell.exe', 'chamou powershell.exe', c);
        assert(!!c && !c.args.some((a) => a.includes('senha-S530')), 'texto fora dos argumentos', c?.args);
        assert(!!c && c.entrada === 'senha-S530-ç', 'texto chegou pela entrada padrão', c?.entrada);
    }

    if (!E_WINDOWS) {
        console.log(`\n(S530-4 a S530-9 dependem do Windows; esta máquina é ${process.platform} — o job Windows do CI cobre.)`);
    } else {
        console.log('\n=== S530-4 — a ferramenta `type` (com secret) não põe o texto nos argumentos ===');
        {
            const f = execFileFalso({ code: 0, out: 'ok' });
            let r;
            try { r = await new ComputerControlTool().execute({ action: 'type', text: 'Senha{S530}+x', secret: true }); } finally { f.restaurar(); }
            const c = f.chamadas[0];
            assert(r?.success === true && r.output === 'Texto digitado (oculto).', 'sucesso, sem texto nem tamanho no resultado', r);
            assert(!!c && !c.args.some((a) => a.includes('S530')), 'texto fora dos argumentos', c?.args);
            assert(!!c && c.entrada === 'Senha{{}S530{}}{+}x', 'entrada recebe o texto com o escape do SendKeys', c?.entrada);
        }

        console.log('\n=== S530-5 — cursor_pos com código ≠ 0 é falha ===');
        {
            const f = execFileFalso({ code: 1, out: '', err: 'erro simulado S530' });
            let r;
            try { r = await new ComputerControlTool().execute({ action: 'cursor_pos' }); } finally { f.restaurar(); }
            assert(r?.success === false && String(r.error).includes('erro simulado S530'), 'falha com o erro do script', r);
        }

        console.log('\n=== S530-6 — PowerShell real: acentos e símbolos chegam íntegros pela entrada ===');
        {
            const texto = 'ação ção ü ~ {x} + % ^ (y) 😀 fim';
            const r = await runPowerShell(['-Action', 'eco-entrada'], texto);
            const lido = r.out ? Buffer.from(r.out, 'base64').toString('utf8') : null;
            assert(r.code === 0, 'eco-entrada saiu com 0', r);
            assert(lido === texto, 'texto lido pelo script é o enviado', { lido, esperado: texto });
        }

        console.log('\n=== S530-7 — PowerShell real: ação desconhecida sai com código ≠ 0 ===');
        {
            const r = await runPowerShell(['-Action', 'acao-inexistente-s530']);
            assert(r.code === 2, 'código 2', r);
            assert(r.err.includes('acao desconhecida'), 'erro diz a ação desconhecida', r.err);
        }

        console.log('\n=== S530-8 — PowerShell real: tecla sozinha não vira modificador duplicado ===');
        {
            const casos: Array<[string, string]> = [['enter', '{ENTER}'], ['ctrl+s', '^s'], ['alt+f4', '%{F4}'], ['alt', 'alt'], ['ctrl', 'ctrl']];
            for (const [tecla, esperado] of casos) {
                const r = await runPowerShell(['-Action', 'eco-tecla', '-Key', tecla]);
                assert(r.code === 0 && r.out === esperado, `"${tecla}" → ${esperado}`, r);
            }
        }

        console.log('\n=== S530-9 — type recusa quebra de linha (viraria Enter sem aprovação) ===');
        {
            const f = execFileFalso({ code: 0, out: 'ok' });
            let r;
            try { r = await new ComputerControlTool().execute({ action: 'type', text: 'linha 1\nlinha 2' }); } finally { f.restaurar(); }
            assert(r?.success === false && /quebra de linha/.test(String(r.error)), 'recusado com o motivo', r);
            assert(f.chamadas.length === 0, 'nada foi digitado', f.chamadas);
        }
    }

    console.log(`\nS530: ${passed} OK, ${failed} falha(s)`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('S530 erro inesperado:', e); process.exit(1); });
