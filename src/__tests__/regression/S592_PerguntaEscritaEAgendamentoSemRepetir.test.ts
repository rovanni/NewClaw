/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S592 (28/12/2026)
 *
 * A pergunta ao usuário é uma pergunta, o agendamento repetido não nasce duas vezes, e o corte do laço não é assunto da resposta.
 *
 * INCIDENTES (produção, 28/12/2026): (1) o juiz de suficiência disse o que faltava e deixou `pergunta_ao_usuario` vazia; a
 * pessoa recebeu "Recorte geográfico dos estaduais (PR/SC/SP)?", o nome interno do dado. (2) um passo repetido criou o mesmo
 * agendamento duas vezes (#4 e #5). (3) as respostas citavam "o loop de ferramentas foi interrompido".
 *
 * REGRESSÃO SE: sem a pergunta do juiz, o nome do dado for enviado com o modelo disponível; sem modelo, o pedido travar; um
 * agendamento igual e ativo for criado de novo; um diferente, desligado ou de outra conversa contar como igual; ou as ordens de
 * parada do laço voltarem sem a orientação de não contar isso ao usuário.
 *
 * Execução: npx ts-node src/__tests__/regression/S592_PerguntaEscritaEAgendamentoSemRepetir.test.ts
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { SchedulerService } from '../../services/SchedulerService';
import { ScheduleTool } from '../../tools/schedule_tool';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

(async () => {
    console.log('\n🧪 S592 — pergunta escrita e agendamento sem repetir\n');

    const prompts: string[] = [];
    const perguntar = (resposta: () => unknown) => {
        const o = Object.create(GoalOrchestrator.prototype) as unknown as { escreverPergunta(p: string, f: string[]): Promise<string> };
        Object.assign(o, { providerFactory: { chatWithFallback: async (m: Array<{ content: string }>) => { prompts.push(m[0].content); return resposta(); } } });
        return o.escreverPergunta('Me avise dos concursos estaduais', ['Recorte geográfico dos estaduais (PR/SC/SP)', 'hora']);
    };
    const escrita = await perguntar(() => ({ status: 'success', content: ' Quais estados te interessam? \n' }));
    assert(escrita === 'Quais estados te interessam?', 'a pergunta escrita pelo modelo é a que sai', escrita);
    assert(prompts[0].includes('Me avise dos concursos estaduais') && prompts[0].includes('- Recorte geográfico dos estaduais (PR/SC/SP)\n- hora') && /MESMO IDIOMA/.test(prompts[0]), 'o modelo recebe o pedido e todos os dados que faltam');
    const cru = 'Recorte geográfico dos estaduais (PR/SC/SP)? hora?';
    assert(await perguntar(() => ({ status: 'timeout', content: '' })) === cru, 'sem resposta do modelo: os dados que faltam, sem travar');
    assert(await perguntar(() => { throw new Error('fora'); }) === cru, 'erro do provedor: idem');

    const svc = new SchedulerService(':memory:', new Database(':memory:'));
    const tool = new ScheduleTool(svc);
    tool.setContext('conversa-S592', 'telegram');
    const criar = (extra: Record<string, unknown> = {}) => tool.execute({ action: 'create', label: 'Vigilante', time: '0 7-21/2 * * *', type_action: 'custom', params: { message: 'Procure vagas' }, ...extra });
    const a = await criar();
    const b = await criar({ label: 'Vigilante de vagas' });
    assert(a.success && b.success && svc.listTasks().length === 1, 'o segundo igual (só o rótulo muda) não é criado', svc.listTasks());
    assert(/já existe/.test(b.output) && b.output.includes('#1') && !b.alteracao, 'o recibo diz que já existia e não relata mudança', b);
    const c = await criar({ params: { message: 'Procure editais' } });
    assert(c.success && svc.listTasks().length === 2 && c.output.includes('Já havia no mesmo horário: #1 "Vigilante"'), 'outro texto no mesmo horário é criado, com o fato no recibo', c.output);
    assert(!a.output.includes('Já havia'), 'sem outro no horário, o recibo não muda');
    await criar({ time: '9h' });
    assert(svc.listTasks().length === 3, 'outro horário é criado');
    svc.toggleTask(1, false);
    await criar();
    assert(svc.listTasks().length === 4, 'o igual que está desligado não impede criar');
    tool.setContext('outra-S592', 'telegram');
    const d = await criar();
    assert(svc.listTasks().length === 5 && !d.output.includes('Já havia'), 'agendamento de outra conversa não conta nem aparece', d.output);
    svc.stopAll();

    const fonte = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
    assert(!fonte.includes('O loop foi interrompido. ') && fonte.split('Isto é só para você, não conte ao usuário').length === 5, 'as quatro ordens de parada dizem que não é assunto da resposta');

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
