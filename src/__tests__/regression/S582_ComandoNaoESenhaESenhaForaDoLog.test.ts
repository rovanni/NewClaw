/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S582 (27/12/2026, ADR-019)
 *
 * ORIGEM: teste com modelo local, instância isolada. O pedido de aprovação mostrava `--password="<CREDENCIAL_OCULTADA>"`. A pessoa
 * respondeu `/cancelar`, o cofre guardou o comando como `senha_1` e a tarefa seguiu aberta. No mesmo teste, a senha do comando
 * ficou em claro no log, na linha `[AUTO-FIX]` do exec_command.
 *
 * REGRESSÃO SE: um comando do NewClaw, ou o "Confirmo" que responde ao pedido, for guardado como senha; uma senha que só parece
 * comando ou resposta passar em claro; ou uma credencial com rótulo chegar ao log (console ou arquivo), também entre aspas
 * escapadas ou cortada ao meio.
 *
 * Execução: npx ts-node src/__tests__/regression/S582_ComandoNaoESenhaESenhaForaDoLog.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s582-'));
const RAIZ = path.join(__dirname, '..', '..');
const LOG = path.join(PASTA, 'auditoria.log');
process.env.LOG_FILE = LOG;
process.env.LOG_LEVEL = 'info';
const cwd = process.cwd();
process.chdir(PASTA);
fs.writeFileSync(path.join(PASTA, '.env'), '');

import { MessageBus } from '../../channels/MessageBus';
import { createLogger } from '../../shared/AppLogger';
import { ocultarCredenciais } from '../../shared/segredos';
import { ExecCommandTool } from '../../tools/exec_command';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// Valores sintéticos: nenhum é credencial real.
const SENHA = 'Xk9#mP2vL7';
const PEDIDO = '🖥️ **Executar comando no servidor**\n\n• `python x.py --password="<CREDENCIAL_OCULTADA>"`\n\n_Confirme para autorizar._';

async function enviar(texto: string, ultimaFala: string): Promise<{ comandos: string[]; noTurno: string[]; respostas: string[] }> {
    const comandos: string[] = [], noTurno: string[] = [], respostas: string[] = [];
    const bus = new MessageBus({} as never, { ultimaFalaDoAssistente: () => ultimaFala } as never);
    const interno = bus as unknown as { adapters: Map<string, unknown>; conversationQueues: { enqueue: (...a: unknown[]) => unknown } };
    interno.adapters.set('web', { channelType: 'web', send: async (r: { text: string }) => { respostas.push(r.text); } });
    bus.registerPriorityCommand('/cancelar', async (m) => { comandos.push(m.text); return 'cancelado'; });
    bus.registerCommand('/segredos', async () => null);
    bus.registerCommand('/skill_approve', async () => null);
    // O que passou do cofre e não era comando de prioridade segue para o turno: basta ver o texto que chegaria lá.
    (bus as unknown as { goalOrchestrator: unknown }).goalOrchestrator = {
        trySupplementActiveGoal: (_c: string, _u: string, t: string) => { noTurno.push(t); return true; },
        guardarComplementoDoTurnoEmAndamento: () => true,
    };
    interno.conversationQueues.enqueue = () => Promise.resolve();
    await bus.processMessage({ channel: 'web', userId: 'u', text: texto, type: 'text', messageId: `${Math.random()}`, rawContext: {} } as never)
        .catch((e) => respostas.push(`ERRO ${e}`));
    return { comandos, noTurno, respostas };
}

const cofre = (): string => fs.readFileSync(path.join(PASTA, '.env'), 'utf-8');

async function main(): Promise<void> {
    console.log('\n=== S582 — comando não é senha, e senha não vai para o log ===\n');

    for (const fala of [PEDIDO, 'Qual é a senha do servidor?']) {
        const antes = cofre();
        const r = await enviar('/cancelar', fala);
        assert(r.comandos[0] === '/cancelar' && cofre() === antes, `/cancelar cancela, e nada vai ao cofre (depois de "${fala.slice(0, 22)}…")`, r);
    }
    {
        const antes = cofre();
        const r = [await enviar('/segredos', PEDIDO), await enviar(' /Segredos. ', PEDIDO)];
        assert(cofre() === antes && r.every(x => x.respostas.every(t => !t.includes('🔐'))), 'um comando comum também não é senha', r);
    }
    for (const resposta of ['Confirmo', 'Cancelar', 'Aprovado']) {
        const r = await enviar(resposta, PEDIDO);
        assert(r.noTurno[0] === resposta, `"${resposta}" responde ao pedido, não é senha`, r);
    }

    console.log('\nO que continua indo ao cofre');
    for (const senha of [SENHA, '/Xk9mP2vL7', 'go#Xk9mP2']) {
        const r = await enviar(senha, 'Qual é a senha do servidor?');
        assert(cofre().includes(senha) && r.comandos.length === 0 && !r.noTurno.join('').includes(senha), `a senha "${senha.slice(0, 3)}…" vai ao cofre`, r);
    }
    await enviar('/skill_approve senha: Zt5!wQ8rN2', PEDIDO);
    assert(cofre().includes('Zt5!wQ8rN2'), 'a senha no argumento de um comando vai ao cofre');

    console.log('\nLog');
    const S = 'Senha-Ficticia-567';
    const comando = `python x.py --password="${S}"`;
    const saida: string[] = [];
    const escrever = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((t: string) => { saida.push(String(t)); return true; }) as never;
    const log = createLogger('TesteS582');
    log.info(`comando ${comando}`, `args=${JSON.stringify({ command: comando })}`, { args: { command: comando }, db_password: S });
    log.info('mysql', JSON.stringify({ command: `mysql -p"${S}" -e x && curl -u "ana:${S}" http://exemplo.test` }));
    log.warn('erro cru', new Error('um Error no lugar do texto') as never);
    log.info('contagem', 'tokens=131072 primeiro_token_ms=125000 goal=goal_1798400841658_abcde path=conversation_check_off');
    // O cano real do exec_command: o comando com `|` é reescrito no Windows e "&&" depois de cd nos dois; a linha sai se mudar.
    await new ExecCommandTool().execute({ command: `echo ${'a'.repeat(84)} --password="${S}"` }).catch(() => undefined);
    process.stdout.write = escrever as never;
    const tudo = saida.join('');
    assert(!tudo.includes(S), 'nenhuma linha do console tem a senha', tudo.split('\n').filter(l => l.includes(S)));
    assert(tudo.includes('um Error no lugar do texto'), 'um valor que não é texto não derruba quem registra');
    assert(tudo.includes('--password=') && tudo.includes('CREDENCIAL_OCULTADA'), 'o resto do comando continua legível');
    assert(tudo.includes('tokens=131072 primeiro_token_ms=125000 goal=goal_1798400841658_abcde path=conversation_check_off'), 'contagens e identificadores não são ocultados', tudo);
    await new Promise(r => setTimeout(r, 200));
    const arquivo = fs.readFileSync(LOG, 'utf-8');
    assert(arquivo.includes('TesteS582') && !arquivo.includes(S), 'nem o arquivo de auditoria');

    console.log('\nAspas escapadas (argumentos em JSON)');
    for (const c of [comando, `curl -u "ana:${S}" http://exemplo.test`, `mysql -p"${S}" -e x`, `curl -H "Authorization: Bearer ${S}"`,
        `{"Cookie": "sid=${S}"}`]) {
        const r = ocultarCredenciais(JSON.stringify({ command: c })).texto;
        let valido = true;
        try { JSON.parse(r); } catch { valido = false; }
        assert(!r.includes(S) && valido, `oculta e o JSON continua válido: ${c.split(' ').slice(0, 2).join(' ')}`, r);
    }

    for (const c of ['PASS="Ab1;cd!efgh"', "DB_PASSWORD='Abcdef1,resto9'", JSON.stringify({ c: 'PASS="Ab1;cd!efgh"' }), '{"token":"Ab1;cd!efgh","ok":"sim"}', '{"command":"DB_PASSWORD=Xk9mP2efgh ./x"}']) {
        const r = ocultarCredenciais(c).texto;
        assert(!/efgh|resto9/.test(r) && r.includes('CREDENCIAL_OCULTADA') && (!c.includes('ok') || r.includes('"ok":"sim"')), `pontuação dentro das aspas: ${c.slice(0, 14)}…`, r);
    }

    console.log('\nCorte');
    for (const arq of ['tools/exec_command.ts', 'tools/ssh_exec.ts']) {
        const fonte = fs.readFileSync(path.join(RAIZ, arq), 'utf-8');
        assert(!/log\.\w+\([^\n]*command\.slice\(/.test(fonte), `${arq}: o comando é limpo antes de ser cortado para o log`);
    }

    console.log(`\nS582 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.chdir(cwd);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
