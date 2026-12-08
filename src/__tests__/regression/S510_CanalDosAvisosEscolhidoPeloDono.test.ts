/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S510 (08/12/2026)
 *
 * O dono escolhe por qual canal os avisos agendados chegam, e o disparo lê a escolha na hora (ADR-049).
 *
 * INCIDENTE (produção Windows, 01 a 08/12/2026): as tarefas #2 (aula de 03/12) e #3 (P4 de 10/12) foram pedidas no
 * painel e nasceram no canal `web`, que não tem push. No disparo de 03/12, o log registrou `send_voice_queued_orphaned
 * ... sem HTTP pendente`: a entrega ficou na memória até a próxima mensagem do painel e sumia ao reiniciar. A dona não
 * recebeu aviso nenhum.
 *
 * REGRESSÃO SE: o primeiro agendamento do dono sem canal escolhido for criado sem perguntar (D1); a escolha não ficar
 * gravada, ou não der para trocar pela conversa (D2); um agendamento do dono deixar de seguir a troca (D3); um aviso para o
 * painel deixar de ser gravado (D4), ou um canal sem push perder o aviso em vez de cair no painel (T7); as opções
 * deixarem de ser medidas (T2); o destino ser adivinhado com várias conversas (T3); outra pessoa trocar o canal do dono
 * ou ter o agendamento desviado para ele (T4, T5); ou a migração deixar de marcar as tarefas antigas do painel (T4).
 *
 * Execução: npx ts-node src/__tests__/regression/S510_CanalDosAvisosEscolhidoPeloDono.test.ts
 */
import Database from 'better-sqlite3';
import { SchedulerService } from '../../services/SchedulerService';
import { OwnerProfileService } from '../../services/OwnerProfileService';
import { AvisosDoDono, DependenciasDosAvisos, PAINEL } from '../../services/AvisosDoDono';
import { ScheduleTool } from '../../tools/schedule_tool';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

/** Instalação simulada: canais com push, conversas conhecidas e listas de acesso mudam por teste. */
function instalacao(opts: { push?: Array<{ canal: string; nome: string }>; conversas?: Record<string, string[]>; permitidos?: Record<string, string[]>; dono?: string } = {}) {
    const db = new Database(':memory:');
    const perfil = new OwnerProfileService(db);
    const estado = {
        push: opts.push ?? [{ canal: 'telegram', nome: 'Telegram' }],
        conversas: opts.conversas ?? { telegram: ['1000001'] },
        permitidos: opts.permitidos ?? { telegram: ['1000001'] },
        dono: opts.dono ?? '',
    };
    const deps: DependenciasDosAvisos = {
        db, perfil,
        canaisComPush: () => estado.push,
        conversasDoCanal: (c) => estado.conversas[c] ?? [],
        usuariosPermitidos: (c) => estado.permitidos[c] ?? [],
        donoConfigurado: () => estado.dono,
    };
    const avisos = new AvisosDoDono(deps);
    const svc = new SchedulerService(':memory:', db);
    return { db, perfil, avisos, svc, estado };
}

const P4 = { action: 'create', label: 'UENP AOC+SO — P4', time: '2099-12-10 18:00', type_action: 'reminder', params: { message: 'Hoje às 21h é a P4.' } };

(async () => {
    console.log('\n🧪 S510 — canal dos avisos escolhido pelo dono\n');

    // ── D1: sem canal escolhido, o primeiro agendamento do dono é recusado com as opções ──
    {
        const { avisos, svc } = instalacao();
        const painel = new ScheduleTool(svc, avisos);
        painel.setContext('user_identity', 'web');
        const r = await painel.execute(P4);
        assert(!r.success && /ainda não têm canal/.test(r.error ?? '') && /telegram \(Telegram\)/.test(r.error ?? '') && /painel/.test(r.error ?? ''), 'D1: sem canal escolhido, o pedido do painel é recusado e lista as opções', r);
        assert(svc.listTasks().length === 0, 'D1: nada é gravado antes da escolha', svc.listTasks());
        const ver = await painel.execute({ action: 'aviso' });
        assert(ver.success && /ainda não têm canal/.test(ver.output), 'action "aviso" sem canal mostra o estado e as opções', ver.output);
    }

    // ── D2 + T3: escolher pelo painel; com uma conversa só, é ela ──
    {
        const { avisos, svc, db } = instalacao();
        const painel = new ScheduleTool(svc, avisos);
        painel.setContext('user_identity', 'web');
        const troca = await painel.execute({ action: 'aviso', canal: 'telegram' });
        assert(troca.success && avisos.preferencia()?.canal === 'telegram' && avisos.preferencia()?.conversa === '1000001', 'D2/T3: escolhido no painel, a única conversa do Telegram vira o destino', { troca, p: avisos.preferencia() });
        const auditoria = db.prepare("SELECT * FROM owner_audit_log WHERE event_type = 'aviso_canal_changed'").all();
        assert(auditoria.length === 1, 'T1: a troca fica no registro de auditoria do dono', auditoria);
        const criada = await painel.execute(P4);
        const t = svc.listTasks()[0];
        assert(criada.success && t?.segue_aviso_do_dono === 1 && /O aviso chega em: Telegram \(conversa 1000001\)/.test(criada.output), 'T4/T6: agendamento do painel segue o dono e o recibo diz onde chega', { criada, t });
        assert(JSON.stringify(avisos.destinoDoDisparo(t!)) === JSON.stringify({ canal: 'telegram', conversa: '1000001' }), 'T7: o disparo vai para o Telegram escolhido', avisos.destinoDoDisparo(t!));

        // D3: trocou para o painel, o mesmo agendamento passa a ir para o painel.
        const praPainel = await painel.execute({ action: 'aviso', canal: PAINEL });
        assert(praPainel.success && avisos.destinoDoDisparo(svc.getTask(t!.id)!).canal === PAINEL, 'D3: depois da troca, o agendamento que já existia segue o canal novo', { praPainel, d: avisos.destinoDoDisparo(svc.getTask(t!.id)!) });
    }

    // ── T3: com várias conversas, não adivinha ──
    {
        const { avisos } = instalacao({ conversas: { telegram: ['1000001', '1000002'] }, permitidos: { telegram: ['1000001', '1000002'] } });
        const r = avisos.trocar('telegram', undefined, { canal: 'web', conversa: 'painel' }, 'painel');
        assert(!r.ok && /2 conversas/.test(r.erro) && avisos.preferencia() === null, 'T3: duas conversas sem dizer qual: recusa, sem gravar', r);
        const ok = avisos.trocar('telegram', '1000002', { canal: 'web', conversa: 'painel' }, 'painel');
        assert(ok.ok && avisos.preferencia()?.conversa === '1000002', 'T3: com a conversa dita, grava ela', ok);
        const inventada = avisos.trocar('telegram', '999', { canal: 'web', conversa: 'painel' }, 'painel');
        assert(!inventada.ok && avisos.preferencia()?.conversa === '1000002', 'T3: conversa que não existe é recusada', inventada);
    }

    // ── T2: opções medidas ──
    {
        const { avisos, estado } = instalacao({ push: [{ canal: 'telegram', nome: 'Telegram' }, { canal: 'discord', nome: 'Discord' }], conversas: { telegram: ['1000001'] } });
        const ops = avisos.opcoes();
        assert(ops.map(o => o.canal).join(',') === 'telegram,discord,painel' && !!ops.find(o => o.canal === 'discord')?.motivo, 'T2: opções são os canais com push e o painel; canal sem conversa vem com o motivo', ops);
        assert(!avisos.trocar('whatsapp', undefined, { canal: 'web', conversa: 'painel' }, 'painel').ok, 'T2: canal sem push (whatsapp) não é aceito');
        assert(!avisos.trocar('discord', undefined, { canal: 'web', conversa: 'painel' }, 'painel').ok, 'T3: canal sem conversa conhecida não é aceito');
        // T7: o canal escolhido some (ex.: token removido) → o aviso cai no painel, com o motivo.
        avisos.trocar('telegram', undefined, { canal: 'web', conversa: 'painel' }, 'painel');
        estado.push = [];
        const d = avisos.destinoDoDisparo({ channel: 'web', chat_id: 'user_identity', segue_aviso_do_dono: 1 });
        assert(d.canal === PAINEL && /não consegue avisar sozinho/.test(d.motivo ?? ''), 'T7: canal escolhido sem push agora: o aviso vai para o painel, com o motivo', d);
    }

    // ── D2 pela conversa + T5 ──
    {
        const { avisos, svc } = instalacao({ permitidos: { telegram: ['1000001', '2000002'] }, conversas: { telegram: ['1000001', '2000002'] }, dono: '1000001' });
        const dona = new ScheduleTool(svc, avisos);
        dona.setContext('1000001', 'telegram', '1000001');
        const r = await dona.execute({ action: 'aviso', canal: 'telegram' });
        assert(r.success && avisos.preferencia()?.conversa === '1000001', 'D2/T3: a dona troca pela própria conversa do Telegram, e o destino é essa conversa', r);
        const outra = new ScheduleTool(svc, avisos);
        outra.setContext('2000002', 'telegram', '2000002');
        const tentativa = await outra.execute({ action: 'aviso', canal: PAINEL });
        assert(!tentativa.success && /só o dono/.test(tentativa.error ?? '') && avisos.preferencia()?.conversa === '1000001', 'T5: outra pessoa não troca o canal do dono', tentativa);
        const dela = await outra.execute(P4);
        const t = svc.listTasks('2000002')[0];
        assert(dela.success && t?.segue_aviso_do_dono === 0 && avisos.destinoDoDisparo(t!).conversa === '2000002', 'T4: o agendamento da outra pessoa fica na conversa dela, sem perguntar', { dela, t });
        const lista = await outra.execute({ action: 'list' });
        const daDona = await dona.execute(P4);
        const listaOutra = await outra.execute({ action: 'list' });
        assert(daDona.success && !listaOutra.output.includes(`#${svc.listTasks('1000001')[0]?.id} `), 'T4: a outra pessoa não vê os agendamentos da dona', { lista: listaOutra.output });
        void lista;
    }

    // ── T5 sem OWNER_USER_ID: único permitido do canal ──
    {
        const { avisos } = instalacao({ permitidos: { telegram: ['1000001'] }, dono: '' });
        assert(avisos.ehDoDono({ canal: 'telegram', conversa: '1000001', usuario: '1000001' }), 'T5: sem OWNER_USER_ID, o único usuário permitido é o dono');
        assert(!avisos.ehDoDono({ canal: 'telegram', conversa: '3000003', usuario: '3000003' }), 'T5: outro usuário não é');
        const { avisos: varios } = instalacao({ permitidos: { telegram: ['1000001', '2000002'] }, dono: '' });
        assert(!varios.ehDoDono({ canal: 'telegram', conversa: '1000001', usuario: '1000001' }), 'T5: com vários permitidos e sem OWNER_USER_ID, ninguém do Telegram é presumido dono');
        assert(varios.ehDoDono({ canal: 'web', conversa: 'conv_1' }), 'T5: o painel sempre é do dono');
    }

    // ── T7 sem preferência + D4: tarefa do painel vai para os avisos gravados ──
    {
        const { avisos } = instalacao();
        const d = avisos.destinoDoDisparo({ channel: 'web', chat_id: 'user_identity', segue_aviso_do_dono: 1 });
        assert(d.canal === PAINEL, 'T7: sem preferência, tarefa do painel vai para os avisos do painel (não para a fila em memória)', d);
        const d2 = avisos.destinoDoDisparo({ channel: 'telegram', chat_id: '1000001', segue_aviso_do_dono: 0 });
        assert(d2.canal === 'telegram' && d2.conversa === '1000001', 'T7: tarefa que não segue o dono fica no próprio canal', d2);
        const id1 = avisos.gravarAvisoDoPainel('Hoje às 21h é a P4.', 3);
        const id2 = avisos.gravarAvisoDoPainel('Outro aviso', 4);
        assert(avisos.avisos().length === 2 && avisos.avisos(id1).map(a => a.id).join() === String(id2), 'D4/T8: avisos gravados; "depois" traz só os mais novos', avisos.avisos());
        assert(avisos.marcarVisto(id1) && !avisos.marcarVisto(id1) && avisos.avisos().map(a => a.id).join() === String(id2), 'T8: visto sai da lista dos não vistos (uma vez só)', avisos.avisos());
    }

    // ── T4: migração marca as tarefas antigas do painel ──
    {
        const db = new Database(':memory:');
        db.exec(`CREATE TABLE scheduled_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'telegram', label TEXT NOT NULL, cron_expr TEXT NOT NULL, action_type TEXT NOT NULL DEFAULT 'custom', action_params TEXT DEFAULT '{}', active INTEGER DEFAULT 0, last_run TEXT, created_at TEXT DEFAULT (datetime('now')))`);
        db.prepare("INSERT INTO scheduled_tasks (chat_id, channel, label, cron_expr) VALUES ('user_identity', 'web', 'do painel', '0 9 * * *'), ('1000001', 'telegram', 'do telegram', '0 9 * * *')").run();
        new SchedulerService(':memory:', db);
        const linhas = db.prepare('SELECT channel, segue_aviso_do_dono FROM scheduled_tasks ORDER BY id').all() as Array<{ channel: string; segue_aviso_do_dono: number }>;
        assert(linhas[0].segue_aviso_do_dono === 1 && linhas[1].segue_aviso_do_dono === 0, 'T4: migração: tarefa antiga do painel segue o dono; as outras ficam onde nasceram', linhas);
        db.prepare("UPDATE scheduled_tasks SET segue_aviso_do_dono = 0 WHERE id = 1").run();
        new SchedulerService(':memory:', db);
        assert((db.prepare('SELECT segue_aviso_do_dono AS s FROM scheduled_tasks WHERE id = 1').get() as { s: number }).s === 0, 'T4: a migração roda uma vez só (não desfaz escolha posterior)');
    }

    console.log(`\n${passed} passaram, ${failed} falharam\n`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
