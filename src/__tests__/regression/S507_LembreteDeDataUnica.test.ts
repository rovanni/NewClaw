/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S507 (30/11/2026, ADR-046)
 *
 * O agendador aceita lembrete de data única ("AAAA-MM-DD HH:MM", hora local): dispara uma vez e se desativa.
 *
 * INCIDENTE (VPS, 30/11/2026): "Me lembra de pagar o mercado pago dia 03/12/2026". O `schedule` só aceitava horário
 * diário ou cron, e "dia 03/12/2026" virou `0 9 3 12 *`, que dispararia todo 3 de dezembro (o cron não guarda o ano). A
 * hora (09:00) foi escolhida pelo planejador, e o objetivo trocou "Mercado Pago" por "conta de mercado".
 *
 * REGRESSÃO SE: a data única deixar de ser aceita no `time` (D1); passar a disparar mais de uma vez, ou sumir da lista
 * depois de disparar (D2); deixar de valer na hora local (D3); uma data inexistente (31/02) ou passada ser aceita; o
 * disparo que falhou desativar o lembrete; o cron recorrente passar a se desativar; o juiz de suficiência deixar de
 * cobrar a hora do lembrete (D4); ou o objetivo do GoalExtractor deixar de manter os nomes como o usuário escreveu (D5).
 *
 * Execução: npx ts-node src/__tests__/regression/S507_LembreteDeDataUnica.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { SchedulerService, proximoDisparo, ehDataUnica } from '../../services/SchedulerService';
import { ScheduleTool } from '../../tools/schedule_tool';
import { descritorSuficienciaDoPedido } from '../../validation/tipos/suficienciaDoPedido';
import { validateToolArgs } from '../../core/ToolRegistry';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const p = (n: number) => String(n).padStart(2, '0');
/** "AAAA-MM-DD HH:MM" na hora local. */
const formatar = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
/** `datetime('now')` do SQLite para um instante: UTC sem fuso. */
const sqlite = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
const esperar = (ms: number) => new Promise(r => setTimeout(r, ms));

(async () => {
    console.log('\n🧪 S507 — lembrete de data única (ADR-046)\n');
    const svc = new SchedulerService(':memory:', new Database(':memory:'));

    console.log('D1 — o campo time aceita a data');
    assert(svc.parseTimeInput('2026-12-03 09:00') === '2026-12-03 09:00', 'aceita "AAAA-MM-DD HH:MM"', svc.parseTimeInput('2026-12-03 09:00'));
    assert(svc.parseTimeInput('2026-12-03T09:00:00') === '2026-12-03 09:00', 'aceita com T e segundos, e grava sem segundos', svc.parseTimeInput('2026-12-03T09:00:00'));
    assert(svc.parseTimeInput('2026-12-03 09:00:00') === '2026-12-03 09:00', 'aceita a forma exata que o modelo mandou no incidente');
    assert(svc.parseTimeInput('2026-02-31 09:00') === '', 'recusa data que não existe (31/02)');
    assert(svc.parseTimeInput('2026-12-03 25:00') === '', 'recusa hora que não existe');
    assert(svc.parseTimeInput('2026-12-03') === '', 'recusa data sem hora (a hora é do usuário, D4)');
    assert(svc.parseTimeInput('0 9 3 12 *') === '0 9 3 12 *' && svc.parseTimeInput('8h, 12h') === '0 8,12 * * *', 'cron e lista de horários seguem como antes');
    {
        // Teste real (glm-5.3): o modelo mandou a data com fuso. O instante é convertido para a hora local da máquina.
        const comFuso = svc.parseTimeInput('2026-12-03T10:00:00-03:00');
        assert(comFuso === formatar(new Date(Date.UTC(2026, 11, 3, 13, 0))), 'aceita ISO com fuso (-03:00) e grava o mesmo instante na hora local', comFuso);
        assert(svc.parseTimeInput('2026-12-03T13:00:00Z') === comFuso, 'Z é o mesmo instante em UTC');
        assert(svc.parseTimeInput('2026-12-03T10:00:00-0300') === comFuso, 'fuso sem dois-pontos também');
        assert(svc.parseTimeInput('2026-02-31T10:00:00-03:00') === '', 'data inexistente com fuso continua recusada');
    }
    assert(/repete todo ano/.test(svc.describeCron('0 10 3 12 *')), 'cron com dia e mês fixos: o recibo diz que repete todo ano', svc.describeCron('0 10 3 12 *'));
    assert(!/repete todo ano/.test(svc.describeCron('0 9 1 * *')) && !/repete todo ano/.test(svc.describeCron('0 9 * * 1')), 'cron mensal ou semanal não diz "todo ano"');

    console.log('\nD3 — hora local, uma vez só');
    {
        const alvo = new Date(2031, 11, 3, 9, 0, 0, 0);   // 03/12/2031 09:00, hora local
        const expr = formatar(alvo);
        const antes = proximoDisparo(expr, new Date(2031, 11, 3, 8, 59));
        assert(!!antes && antes.getTime() === alvo.getTime(), 'antes da data, o próximo disparo é ela, na hora local', antes);
        assert(proximoDisparo(expr, alvo) === null, 'na própria data (estritamente depois), não há próximo: dispara uma vez');
        assert(proximoDisparo(expr, new Date(2032, 0, 1)) === null, 'depois dela, nunca mais (o cron "0 9 3 12 *" voltaria todo ano)');
        assert(ehDataUnica(expr) && !ehDataUnica('0 9 3 12 *'), 'ehDataUnica distingue a data do cron');
        assert(svc.describeCron(expr) === 'uma vez, em 03/12/2031 às 09:00 (hora local)', 'o recibo diz que é uma vez, com a data e a hora local', svc.describeCron(expr));
    }

    console.log('\nCriar pela ferramenta');
    {
        const tool = new ScheduleTool(svc);
        tool.setContext('conversa-S507', 'telegram');
        const futuro = new Date(); futuro.setFullYear(futuro.getFullYear() + 1); futuro.setSeconds(0, 0);
        const r = await tool.execute({ action: 'create', label: 'Pagar o Mercado Pago', time: formatar(futuro), type_action: 'custom', params: { message: 'Pagar o Mercado Pago' } });
        assert(r.success && /uma vez, em/.test(r.output) && /uma vez só; depois o lembrete fica desativado/.test(r.output), 'o recibo diz uma vez e que fica desativado depois', r.output);
        // Revisão do PR: `time: 9` passa a ser recusado no despacho (tipo-lista no esquema quebraria o Gemini); a recusa pede texto.
        assert(/"time" precisa ser texto/.test(validateToolArgs(tool, { action: 'create', label: 'clima', time: 9 }) ?? ''), 'time em número é recusado no despacho, pedindo texto');
        assert((tool.parameters.properties.time as { type: unknown }).type === 'string', 'o esquema do time tem um tipo só (o Gemini aceita um tipo por campo)');
        const semTipo = await tool.execute({ action: 'create', label: 'Avisar', time: formatar(futuro), params: { message: 'Ligar para o contador' } });
        const gravadaSemTipo = svc.listTasks('conversa-S507').find(t => t.label === 'Avisar');
        assert(semTipo.success && !!gravadaSemTipo && JSON.parse(gravadaSemTipo.action_params).message === 'Ligar para o contador',
            'params sem type_action vale (antes a mensagem era trocada pelo rótulo)', gravadaSemTipo?.action_params);
        const passado = await tool.execute({ action: 'create', label: 'passou', time: '2020-01-01 09:00' });
        assert(!passado.success && /já passou/.test(passado.error ?? ''), 'data passada é recusada, dizendo que já passou', passado.error);
        const semFormato = await tool.execute({ action: 'create', label: 'x', time: '03/12/2026' });
        assert(!semFormato.success && /AAAA-MM-DD HH:MM/.test(semFormato.error ?? ''), 'formato não aceito: o erro mostra o formato da data única', semFormato.error);
        const listaDaTool = new ScheduleTool(svc); listaDaTool.setContext('conversa-S507', 'telegram');
        const lista = await listaDaTool.execute({ action: 'list' });
        assert(/Pagar o Mercado Pago/.test(lista.output) && /uma vez, em/.test(lista.output), 'a lista mostra o lembrete como "uma vez"', lista.output);
        svc.stopAll();
    }

    console.log('\nD2 — depois de disparar, desativa e fica na lista');
    {
        const db = new Database(':memory:');
        const s = new SchedulerService(':memory:', db);
        const disparos: number[] = [];
        let falhar = false;
        s.setTriggerHandler(async t => { if (falhar) throw new Error('canal fora'); disparos.push(t.id); });
        const futuro = new Date(); futuro.setFullYear(futuro.getFullYear() + 1);
        const unica = s.createTask('c', 'lembrete', formatar(futuro), 'custom', '{}');
        const semanal = s.createTask('c', 'semanal', '0 9 * * 1', 'custom', '{}');
        s.stopAll();
        // Simula o NewClaw fora do ar na hora: a data passou há 2 minutos, e as duas foram criadas antes dela.
        const passou = new Date(Date.now() - 2 * 60 * 1000); passou.setSeconds(0, 0);
        const criadaEm = sqlite(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
        db.prepare('UPDATE scheduled_tasks SET cron_expr = ?, created_at = ? WHERE id = ?').run(formatar(passou), criadaEm, unica.id);
        db.prepare('UPDATE scheduled_tasks SET created_at = ? WHERE id = ?').run(criadaEm, semanal.id);

        falhar = true;
        s.startAll();
        await esperar(50);
        const aposFalha = s.getTask(unica.id)!;
        assert(!!aposFalha.active && aposFalha.last_run === null, 'disparo que falhou: o lembrete continua ativo, sem last_run (dispara na próxima subida)', aposFalha);
        s.stopAll();

        falhar = false;
        s.startAll();
        await esperar(50);
        const depois = s.getTask(unica.id)!;
        assert(disparos.includes(unica.id), 'o lembrete perdido dispara, atrasado, ao voltar', disparos);
        assert(!depois.active && depois.last_run !== null, 'depois de disparar: desativado e com last_run, ainda na lista', depois);
        assert(!!s.getTask(semanal.id)!.active, 'o cron recorrente não se desativa ao disparar');
        s.stopAll();

        const n = disparos.filter(id => id === unica.id).length;
        s.startAll();
        await esperar(50);
        assert(disparos.filter(id => id === unica.id).length === n, 'nova subida: o lembrete já disparado não dispara de novo');
        s.stopAll();

        let erroReativar = '';
        try { s.toggleTask(unica.id, true); } catch (e) { erroReativar = (e as Error).message; }
        assert(/data única/.test(erroReativar) && /já passou/.test(erroReativar), 'reativar o lembrete que já passou é recusado', erroReativar);
    }

    console.log('\nD4 — o juiz de suficiência cobra a hora do lembrete');
    assert(descritorSuficienciaDoPedido.checklist.some(c => /Lembrete, aviso ou agendamento/.test(c) && /HORA/.test(c) && /nunca suponha um horário/.test(c)),
        'o checklist trata a hora do lembrete como dado do usuário');

    console.log('\nD5 — o objetivo do GoalExtractor mantém os nomes do usuário');
    {
        const src = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'GoalExtractor.ts'), 'utf-8');
        assert(/"objective" usa as palavras do usuário/.test(src) && /nomes, marcas, empresas, produtos e termos ficam exatamente como ele escreveu/.test(src),
            'a instrução do objective pede os nomes como o usuário escreveu');
        assert(/objective="lembrete para pagar o Mercado Pago em 03\/12\/2026"/.test(src), 'com o exemplo do incidente');
    }

    console.log('\nO planejador recebe o instante atual (teste real: "amanhã às 15h30" virou exec_command para descobrir a data)');
    {
        const { agoraParaOPlanejador, horaLocalComFuso, fusoLocal } = require('../../shared/horaLocal');
        const d = new Date(2026, 10, 30, 22, 20);   // segunda-feira, 30/11/2026 22:20, hora local
        const linha = agoraParaOPlanejador(d);
        assert(linha.includes('segunda-feira') && linha.includes('30/11/2026 22:20') && linha.includes('data 2026-11-30') && linha.includes(`(${fusoLocal(d)})`),
            'a linha traz dia da semana, data e hora locais, data ISO e o fuso medido', linha);
        assert(/^UTC[+-]\d{2}:\d{2}$/.test(fusoLocal(d)), 'o fuso sai no formato UTC±HH:MM', fusoLocal(d));
        assert(horaLocalComFuso(d) === `30/11/2026 22:20 (${fusoLocal(d)})`, 'a hora local com fuso tem o formato do disparo atrasado');
        const loop = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'GoalExecutionLoop.ts'), 'utf-8');
        assert(/private async contextualize\([^)]*\): Promise<string> \{[\s\S]{0,400}const parts: string\[\] = \[agoraParaOPlanejador\(\)\];/.test(loop),
            'o contextualize (plano e replano) começa pelo instante atual');
        const controller = fs.readFileSync(path.join(process.cwd(), 'src', 'core', 'AgentController.ts'), 'utf-8');
        assert(/horaLocalComFuso\(info\.atrasadoDe\)/.test(controller) && !/const local = \(d: Date\)/.test(controller),
            'o disparo atrasado usa o mesmo formato, sem cópia local');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S507 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
