/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S598 (trocar ou dispensar a chave de um servidor pede confirmação em todos os modos)
 *
 * Caso real (28/12/2026): o ssh recusou a conexão porque a chave do servidor tinha mudado, e o agente rodou `ssh-keygen -R` e
 * `ssh-keyscan >> known_hosts` sem perguntar. A chave era legítima; num ataque, ele teria gravado a do invasor.
 *
 * Execução: npx ts-node src/__tests__/regression/S598_ChaveDeServidorSoComConfirmacao.test.ts
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cp = require('child_process');
import express from 'express';
import Database from 'better-sqlite3';
import type { AddressInfo } from 'net';
import { createChatRouter } from '../../dashboard/routes/chat';
import { WorkflowEngine } from '../../loop/WorkflowEngine';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { AuthorizationManager } from '../../loop/AuthorizationManager';
import { ExecCommandTool } from '../../tools/exec_command';
import { SshExecTool } from '../../tools/ssh_exec';
import { WriteTool } from '../../tools/write_tool';
import { EditTool } from '../../tools/edit_tool';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const COMANDO_REAL = 'ssh-keygen -f /home/pessoa/.ssh/known_hosts -R 203.0.113.10 >/dev/null 2>&1; keys=$(ssh-keyscan -T 5 203.0.113.10 2>/dev/null); if [ -n "$keys" ]; then echo "$keys" >> /home/pessoa/.ssh/known_hosts; fi';

const PERGUNTAM = [
    COMANDO_REAL,
    'ssh-keygen -R 203.0.113.10',
    'ssh-keyscan 203.0.113.10 >> ~/.ssh/known_hosts',
    'ssh-keyscan 203.0.113.10 | tee -a ~/.ssh/known_hosts',
    'rm ~/.ssh/known_hosts',
    'rm ~/.ssh/known_""hosts',
    'rm ~/.ssh/known\\_hosts',
    'rm -rf ~/.ssh',
    "sed -i '7d' ~/.ssh/known_hosts",
    'Remove-Item "$env:USERPROFILE\\.ssh\\known_hosts"',
    'Remove-Item -Recurse "$env:USERPROFILE\\.ssh"',
    'ssh -o StrictHostKeyChecking=no pessoa@203.0.113.10 uptime',
    'ssh -o "StrictHostKeyChecking no" pessoa@203.0.113.10 uptime',
    'scp -o stricthostkeychecking=off a.txt pessoa@203.0.113.10:',
    'ssh -o UserKnownHostsFile=/dev/null pessoa@203.0.113.10 uptime',
    'ssh -o HostKeyAlias=outro -o StrictHostKeyChecking=accept-new pessoa@203.0.113.10 uptime',
    'ssh://servidor/ssh-keygen -R 203.0.113.10',
];

const NAO_PERGUNTAM = [
    'cat ~/.ssh/config 2>/dev/null; grep -n "203.0.113.10" ~/.ssh/known_hosts 2>/dev/null | head -5',
    'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub',
    'ssh-keyscan -T 5 203.0.113.10',
    'ssh -o StrictHostKeyChecking=accept-new pessoa@203.0.113.10 uptime',
    'ssh -o StrictHostKeyChecking=yes pessoa@203.0.113.10 uptime',
    'mkdir -p ~/.ssh && chmod 700 ~/.ssh',
    'bash vigilante_emails.sh',
];

async function main(): Promise<void> {
    const modoAntes = permissionRegistry.getMode();
    ToolRegistry.register(new ExecCommandTool(), { dangerous: true });
    ToolRegistry.register(new SshExecTool(), { dangerous: true });
    ToolRegistry.register(new WriteTool());
    ToolRegistry.register(new EditTool());
    try {
        for (const modo of [OperationalMode.DEVELOPER, OperationalMode.GOD]) {
            permissionRegistry.setMode(modo, 'test-s598', true);
            assert(permissionRegistry.getMode() === modo && permissionRegistry.can('auto_approve_exec'), `montagem: modo ${modo}, que aprova comandos sozinho`);
            console.log(`\n=== S598-1 — Perguntam no modo ${modo} ===`);
            for (const command of PERGUNTAM) assert(ToolRegistry.requiresAuthorization('exec_command', { command }), command.slice(0, 90));
            console.log(`\n=== S598-2 — Seguem sem perguntar no modo ${modo} ===`);
            for (const command of NAO_PERGUNTAM) assert(!ToolRegistry.requiresAuthorization('exec_command', { command }), command.slice(0, 90));

            console.log(`\n=== S598-3 — As outras ferramentas que chegam ao mesmo arquivo (${modo}) ===`);
            assert(ToolRegistry.requiresAuthorization('ssh_exec', { host: 'servidor', command: 'ssh-keygen -R 203.0.113.10' }), 'ssh_exec que muda a lista do servidor pergunta');
            assert(!ToolRegistry.requiresAuthorization('ssh_exec', { host: 'servidor', command: 'uptime' }), 'ssh_exec comum não pergunta');
            for (const nome of ['/home/pessoa/.ssh/known_hosts', 'C:\\Users\\pessoa\\.ssh\\known_hosts', '/etc/ssh/ssh_known_hosts']) {
                assert(ToolRegistry.confirmacaoDoDono('write', { path: nome, content: 'x' }) !== null, `write em ${nome} pergunta`);
                assert(ToolRegistry.confirmacaoDoDono('edit', { path: nome }) !== null, `edit em ${nome} pergunta`);
            }
            assert(ToolRegistry.requiresAuthorization('write', { path: '/home/pessoa/.ssh/known_hosts', content: 'x' }), 'e o portão obedece à ferramenta');
            assert(!ToolRegistry.requiresAuthorization('write', { path: 'aula_known_hosts.md', content: 'x' }), 'write noutro arquivo não pergunta');
        }

        console.log('\n=== S598-4 — O que a pessoa lê no pedido ===');
        {
            const { text } = new AuthorizationManager().formatRequest('exec_command', { command: COMANDO_REAL }, 'txn');
            assert(text.includes('Mudar em quais servidores confiar por SSH'), 'diz o que a ação muda', text);
            assert(text.includes('ssh-keyscan -T 5 203.0.113.10'), 'mostra o comando', text);
            assert(text.includes('alguém se passa por ele'), 'avisa do risco', text);
            assert(!/apagado|backup/i.test(text), 'não usa o aviso de apagar dado', text);
        }

        {
            const motor = new WorkflowEngine(new Database(':memory:'));
            motor.createTransaction('c', 'exec_command', { command: COMANDO_REAL }, { workflow: 'goal_step', step: 'exec_command', userGoal: 'x' });
            motor.createTransaction('d', 'exec_command', { command: 'python publicar.py' }, { workflow: 'goal_step', step: 'exec_command', userGoal: 'x' });
            const servidor = express().use('/api/chat', createChatRouter({ controller: { getActiveTurns: () => [], getWorkflowEngine: () => motor } } as any)).listen(0, '127.0.0.1');
            await new Promise(ok => servidor.once('listening', ok));
            const cartao = async (id: string): Promise<string> => {
                const corpo: any = await (await fetch(`http://127.0.0.1:${(servidor.address() as AddressInfo).port}/api/chat/active?sessionId=${id}`)).json();
                return String(corpo.pendingAuth?.[0]?.detail);
            };
            const daChave = await cartao('c');
            const comum = await cartao('d');
            servidor.close();
            assert(daChave.startsWith('Mudar em quais servidores confiar por SSH\nssh-keygen'), 'o cartão do painel diz o que muda e mostra o comando', daChave);
            assert(comum === 'python publicar.py', 'o cartão de um comando comum não muda', comum);
        }

        console.log('\n=== S598-5 — A recusa por chave trocada volta como fato, com a chave apresentada ===');
        {
            const original = cp.execFile;
            const recusa = async (stderr: string): Promise<string> => {
                cp.execFile = (_f: string, _a: string[], _o: unknown, cb: (e: unknown, o: string, s: string) => void) => { cb(Object.assign(new Error('falhou'), { code: 255 }), '', stderr); };
                try {
                    const r = await new SshExecTool().execute({ host: 'pessoa@203.0.113.10', command: 'uptime' });
                    assert(r.success === false, 'continua sendo falha');
                    return r.error ?? '';
                } finally { cp.execFile = original; }
            };
            const moldura = '@'.repeat(59);
            const trocada = await recusa(`${moldura}\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n${moldura}\nThe fingerprint for the ED25519 key sent by the remote host is\nSHA256:abcDEF123.\nHost key verification failed.\n`);
            assert(trocada.includes('ED25519 SHA256:abcDEF123.') && trocada.includes('nada rodou lá'), 'traz a chave apresentada e diz que nada rodou', trocada);
            assert(trocada.includes('confirmação da pessoa'), 'diz de quem é a decisão', trocada);
            const outra = await recusa('Host key verification failed.\n');
            assert(!outra.includes('não é a que estava guardada'), 'outra falha de chave não é dada como chave trocada', outra);
        }
    } finally {
        permissionRegistry.setMode(modoAntes, 'test-s598-restore', true);
    }
    console.log(`\nS598: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
