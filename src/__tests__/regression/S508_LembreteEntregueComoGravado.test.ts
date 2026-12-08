/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S508 (08/12/2026)
 *
 * O texto do agendamento chega ao disparo, e o lembrete (`reminder`) no horário é entregue como foi gravado, sem turno do
 * agente (ADR-046, adendo de 08/12/2026: D8 e D9).
 *
 * INCIDENTE (produção Windows, 25/10 a 07/12/2026): a tarefa #1 ("Prioridade UENP fim do ano: iniciar Gestão de Memória
 * na próxima aula de AOC+SO e agendar P3/P4") disparava todo dia às 17h. O esquema do `params` não declarava campos, o
 * modelo gravou `summary` (e `mensagem` nas tarefas #2 e #3), e o disparo, que lê `message`, mandou só o rótulo ao agente.
 * Com o rótulo no imperativo, o agente passava ~10 minutos varrendo o disco: até 19 `exec_command` por disparo. As tarefas
 * `[AGENDADO]` somaram 56% da entrada do AgentLoop de 19/11 a 07/12/2026.
 *
 * REGRESSÃO SE: `params` voltar a aceitar campo não declarado (`summary`, `mensagem`); um campo aninhado com tipo errado
 * passar; a recusa deixar de nomear o campo de dentro; `type_action` voltar a aceitar tipo fora da lista; `reminder` sem
 * texto ser criado; o recibo deixar de dizer o que o disparo vai entregar ou pedir; o lembrete no horário voltar a passar
 * pelo agente; o atrasado, um `custom` ou um `params` sem `message` passarem a ser entregues sem o agente; ou o
 * planejador voltar a receber argumentos de uma lista escrita à mão em vez do esquema da ferramenta (D10).
 *
 * Execução: npx ts-node src/__tests__/regression/S508_LembreteEntregueComoGravado.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { validateToolArgs, argumentosDoEsquema } from '../../core/ToolRegistry';
import { SchedulerService, textoDoLembreteNoHorario } from '../../services/SchedulerService';
import { ScheduleTool } from '../../tools/schedule_tool';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// Os `params` gravados nas três tarefas da produção Windows (texto encurtado).
const TAREFA_1 = { summary: 'AOC+SO fechado: última aula 16/10 (Deadlock p02); faltam gestão de memória…', type_action: 'custom' };
const TAREFA_3 = { mensagem: 'Hoje às 21h é a P4 — avaliação final de AOC+SO (OBT.2738).' };

(async () => {
    console.log('\n🧪 S508 — lembrete entregue como gravado\n');

    const svc = new SchedulerService(':memory:', new Database(':memory:'));
    const tool = new ScheduleTool(svc);
    tool.setContext('conversa-S508', 'telegram');
    const criar = (extra: Record<string, unknown>) => ({ action: 'create', label: 'UENP AOC+SO — P4 qui 10/12 21h', time: '2099-12-10 18:00', ...extra });

    console.log('D9 — params com campos declarados');
    {
        const r1 = validateToolArgs(tool, criar({ type_action: 'custom', params: TAREFA_1 }));
        assert(!!r1 && /"params" não tem: summary, type_action/.test(r1), 'o params da tarefa #1 (summary) é recusado, nomeando os campos', r1);
        assert(!!r1 && /Campos aceitos em "params": message, city, coins/.test(r1), 'e a recusa lista os campos aceitos', r1);
        const r3 = validateToolArgs(tool, criar({ type_action: 'reminder', params: TAREFA_3 }));
        assert(!!r3 && /"params" não tem: mensagem/.test(r3), 'o params das tarefas #2 e #3 (mensagem) é recusado', r3);
        assert(validateToolArgs(tool, criar({ type_action: 'reminder', params: { message: 'Hoje às 21h é a P4.' } })) === null, 'params com message passa');
        assert(validateToolArgs(tool, criar({ type_action: 'weather', params: { city: 'Bandeirantes' } })) === null, 'weather com city passa');
        assert(validateToolArgs(tool, criar({ type_action: 'crypto', params: { coins: ['bitcoin'] } })) === null, 'crypto com coins (lista) passa');
        const tipo = validateToolArgs(tool, criar({ type_action: 'crypto', params: { coins: 'bitcoin' } }));
        assert(!!tipo && /Campo "params\.coins" precisa ser lista; veio texto/.test(tipo), 'tipo errado dentro do params é recusado, com o caminho do campo', tipo);
        const enumErrado = validateToolArgs(tool, criar({ type_action: 'lembrete', params: { message: 'x' } }));
        assert(!!enumErrado && /Valor "lembrete" inválido para "type_action"/.test(enumErrado), 'type_action fora da lista é recusado', enumErrado);
        const fora = validateToolArgs(tool, { action: 'list', frequency: 'weekly' });
        assert(fora === 'Campos que esta ferramenta não tem: frequency. Nada foi feito. Campos aceitos: action, canal, conversa, label, time, type_action, params, task_id, active.', 'a recusa do nível de cima não mudou (S493)', fora);
    }

    console.log('\nD8 — reminder na criação');
    {
        const vazio = await tool.execute(criar({ type_action: 'reminder', params: { message: '  ' } }));
        assert(!vazio.success && /params\.message/.test(vazio.error ?? ''), 'reminder sem texto não é criado', vazio);
        assert(svc.listTasks('conversa-S508').length === 0, 'e nada foi gravado');
        const ok = await tool.execute(criar({ type_action: 'reminder', params: { message: 'Hoje às 21h é a P4.' } }));
        assert(ok.success && /📝 Vai entregar: "Hoje às 21h é a P4\."/.test(ok.output), 'o recibo do reminder diz o texto que vai sair', ok.output);
        const sem = await tool.execute(criar({ label: 'Prioridade UENP: iniciar Gestão de Memória', type_action: 'custom' }));
        assert(sem.success && /🤖 Pedido ao agente no disparo: "Prioridade UENP: iniciar Gestão de Memória"/.test(sem.output), 'o recibo do custom sem message mostra que só o rótulo vai ao agente', sem.output);
        const gravada = svc.listTasks('conversa-S508').find(t => t.action_type === 'reminder');
        assert(!!gravada && JSON.parse(gravada.action_params).message === 'Hoje às 21h é a P4.', 'o reminder grava o message', gravada?.action_params);
    }

    console.log('\nD8 — o que o disparo entrega sem o agente');
    {
        const lembrete = { action_type: 'reminder', action_params: JSON.stringify({ message: 'Hoje às 21h é a P4.' }) };
        assert(textoDoLembreteNoHorario(lembrete) === 'Hoje às 21h é a P4.', 'reminder no horário: entregue como gravado');
        assert(textoDoLembreteNoHorario(lembrete, { atrasadoDe: new Date('2026-12-10T21:00:00Z') }) === undefined, 'reminder atrasado: vai ao agente, que verbaliza o atraso');
        assert(textoDoLembreteNoHorario({ action_type: 'custom', action_params: JSON.stringify({ message: 'Confira a ata' }) }) === undefined, 'custom: vai ao agente');
        assert(textoDoLembreteNoHorario({ action_type: 'reminder', action_params: JSON.stringify(TAREFA_3) }) === undefined, 'reminder gravado sem message (dado antigo): vai ao agente, sem adivinhar a chave');
        assert(textoDoLembreteNoHorario({ action_type: 'reminder', action_params: 'Lembrete: pagar' }) === undefined, 'params ilegível: vai ao agente, sem cair');
    }

    console.log('\nD10 — o planejador lê os argumentos do esquema');
    {
        // Teste real (08/12/2026, Qwen4 local): sem o schedule na lista escrita à mão, o planejador inventou `title`,
        // `datetime`, `timezone`, `repeat` na primeira tentativa e `text`, `date`, `note` dentro do params na seguinte. Só com
        // os nomes, a rodada seguinte gravou "hoje às 01:03" como `time: "01:03"` (todo dia): o formato está na descrição.
        const campos = argumentosDoEsquema(tool.parameters);
        const nomes = campos.map(c => c.split(/[ :(]/)[0]);
        assert(JSON.stringify(nomes) === JSON.stringify(['action*', 'canal', 'conversa', 'label', 'time', 'type_action', 'params', 'params.message', 'params.city', 'params.coins', 'task_id', 'active']),
            'um campo por linha, com obrigatório e o caminho dos campos do params', nomes);
        assert(campos.some(c => c.startsWith('type_action (reminder|custom|weather|crypto) — ')), 'o enum aparece', campos);
        assert(campos.some(c => c.startsWith('params.coins: lista — crypto')) && campos.some(c => c.startsWith('task_id: número')), 'os tipos que não são texto aparecem', campos);
        const time = campos.find(c => c.startsWith('time — ')) ?? '';
        assert(/Uma vez só, numa data: "AAAA-MM-DD HH:MM"/.test(time), 'a descrição do time vai junto, com o formato da data única', time);
        const fonte = fs.readFileSync(path.join(__dirname, '../../loop/GoalPlanner.ts'), 'utf-8');
        assert(/ARGUMENTOS DE CADA TOOL[\s\S]{0,200}\$\{argumentosDasTools\(callableTools\)\}/.test(fonte), 'o bloco de contratos do planejador inclui os argumentos gerados do esquema');
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
