/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S538 (18/12/2026): os achados da rodada 4 da validação real com o Qwen4 (ramo da etapa 1 da
 * comunicação).
 *
 *   1 — o juiz de conclusão: as cercas de código DENTRO de `resposta_ao_usuario` chegam ao usuário (antes,
 *       `extrairObjetoDoVeredito` apagava toda cerca do texto antes de ler o JSON).
 *   2 — recibo da ligação na memória: a relação pelo rótulo ("relacionado", "hospeda"), sem `_` (que punha a linha inteira
 *       entre crases) e sem o nome técnico.
 *   3 — recibo: os nós que o grafo cria na instalação saem pelo que são ("o seu perfil"), não por "USER"/"TOOLS".
 *   4 — aviso de volta com retomada: a linha do fuso sai uma vez, no fim da mensagem inteira.
 *   5 — relato: a etapa repetida depois de um 'partial' não aparece como concluída e como "▶ Agora" ao mesmo tempo.
 *
 * Execução: npx ts-node src/__tests__/regression/S538_AchadosDaRodada4ComOQwen4.test.ts
 */
import Database from 'better-sqlite3';
import { extrairObjetoDoVeredito } from '../../validation/contratoDeValidacao';
import { ReinicioDoProcesso, type TurnoEmAndamento } from '../../core/ReinicioDoProcesso';
import { montarRelatoDeProgresso } from '../../loop/relatoDeProgresso';
import { MemoryManager } from '../../memory/MemoryManager';
import { EmbeddingService } from '../../memory/EmbeddingService';
import { nomeDoNo } from '../../memory/MemoryFacade';
import { MemoryWriteTool } from '../../tools/memory_write';
import { textoOuLiteral } from '../../loop/AuthorizationManager';
import type { Goal, PlanStep } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  OK ${msg}`); passed++; }
    else { console.error(`  FALHOU: ${msg}`, detail ?? ''); failed++; }
}

async function quieto<T>(f: () => Promise<T>): Promise<T> {
    const orig = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
    console.log = console.info = console.warn = console.debug = () => undefined;
    try { return await f(); } finally { Object.assign(console, orig); }
}

async function main(): Promise<void> {
    console.log('\n=== S538-1 — cercas de código dentro da resposta do juiz ===');
    {
        // O caso real (P6): o juiz escreveu a resposta com um bloco de saída e um bloco `bat`, e o modelo cercou o JSON.
        const resposta = 'Pronto. Os testes:\n```\nRan 17 tests in 0.01s\nOK\n```\nPara rodar:\n```bat\npy -3 -m unittest\n```';
        const saida = '```json\n' + JSON.stringify({ estado: 'aprovado', motivo: 'ok', resposta_ao_usuario: resposta }) + '\n```';
        const o = extrairObjetoDoVeredito(saida);
        assert(o?.resposta_ao_usuario === resposta, 'a resposta sai inteira, com as duas cercas', o?.resposta_ao_usuario);
        // O que a remoção das cercas fazia antes continua funcionando: análise em prosa, com cerca, antes do objeto.
        const comProsa = 'Analisando:\n```\nexemplo { solto }\n```\nVeredito:\n```json\n{"estado":"reprovado","motivo":"falta o README"}\n```';
        assert(extrairObjetoDoVeredito(comProsa)?.estado === 'reprovado', 'prosa com cerca e chave solta antes do objeto: o veredito é achado');
        assert(extrairObjetoDoVeredito('{"estado":"aprovado","motivo":"x"}')?.estado === 'aprovado', 'objeto sem cerca: achado');
    }

    console.log('\n=== S538-2/3 — recibo da ligação ===');
    {
        const db = new (Database as any)(':memory:');
        new EmbeddingService(db);
        const mm = new MemoryManager(db, 'http://mock-ollama:11434');
        const escrita = new MemoryWriteTool(mm);
        await quieto(() => escrita.execute({ action: 'create', id: 'n_srv', type: 'infrastructure', name: 'Servidor Sonora', content: 'x' }));
        await quieto(() => escrita.execute({ action: 'create', id: 'n_proj', type: 'project', name: 'Playlist Favoritas', content: 'y' }));
        await quieto(() => escrita.execute({ action: 'create', id: 'n_fato', type: 'fact', name: 'local do arquivo', content: 'z' }));

        const hospeda = await quieto(() => escrita.execute({ action: 'connect', from: 'n_srv', to: 'n_proj', relation: 'hosts' }));
        assert(hospeda.alteracao === 'Ligou "Servidor Sonora" a "Playlist Favoritas" (relação: hospeda)', 'relação válida: o rótulo da ontologia', hospeda.alteracao);
        // O caso real: "hosts" de fato para fato vira related_to; o recibo diz "relacionado", sem `_`.
        const trocada = await quieto(() => escrita.execute({ action: 'connect', from: 'n_fato', to: 'n_proj', relation: 'hosts' }));
        assert(trocada.alteracao === 'Ligou "local do arquivo" a "Playlist Favoritas" (relação: relacionado)', 'relação trocada pelo grafo: o rótulo da gravada', trocada.alteracao);
        assert(!trocada.alteracao!.includes('_') && textoOuLiteral(trocada.alteracao!) === trocada.alteracao, 'sem `_`: a linha sai como texto, sem crases', textoOuLiteral(trocada.alteracao!));
        assert(/\[related_to\]/.test(trocada.output) && /gravada como "related_to"/.test(trocada.output), 'para o agente, o nome técnico continua', trocada.output);
        const fora = await quieto(() => escrita.execute({ action: 'connect', from: 'n_fato', to: 'n_srv', relation: 'mora_perto_de' }));
        assert(fora.alteracao === 'Ligou "local do arquivo" a "Servidor Sonora" (relação: mora perto de)', 'relação fora da ontologia: o nome, sem `_`', fora.alteracao);

        const aoPerfil = await quieto(() => escrita.execute({ action: 'connect', from: 'n_fato', to: 'core_user', relation: 'related_to' }));
        assert(aoPerfil.alteracao === 'Ligou "local do arquivo" ao seu perfil (relação: relacionado)', 'nó do sistema "USER": pelo que é, com "ao"', aoPerfil.alteracao);
        const asFerramentas = await quieto(() => escrita.execute({ action: 'connect', from: 'n_fato', to: 'core_tools', relation: 'related_to' }));
        assert(asFerramentas.alteracao === 'Ligou "local do arquivo" às ferramentas do assistente (relação: relacionado)', 'nó do sistema "TOOLS": pelo que é, com "às"', asFerramentas.alteracao);
        // Na origem, sem preposição: o nome com o artigo.
        const doPerfil = await quieto(() => escrita.execute({ action: 'connect', from: 'core_user', to: 'n_proj', relation: 'related_to' }));
        assert(doPerfil.alteracao === 'Ligou o seu perfil a "Playlist Favoritas" (relação: relacionado)', 'nó do sistema na origem: "o seu perfil"', doPerfil.alteracao);
        const aoEstado = await quieto(() => escrita.execute({ action: 'connect', from: 'n_fato', to: 'agent_state', relation: 'related_to' }));
        assert(!!aoEstado.alteracao && !aoEstado.alteracao.includes('_') && /ao estado do assistente/.test(aoEstado.alteracao), 'agent_state: sem o `_` do nome', aoEstado.alteracao);
        assert(nomeDoNo({ id: 'n_qualquer', name: 'USER' }) === '"USER"', 'nó comum com o mesmo nome: sai pelo nome (a tabela é por id)');
    }

    console.log('\n=== S538-4 — aviso de volta com retomada: fuso no fim ===');
    {
        const agora = new Date(2026, 11, 18, 10, 0);
        const desligou = new Date(2026, 11, 18, 9, 50);
        const dono = { canal: 'telegram', conversa: 'dono' };
        const turno: TurnoEmAndamento = { correlationId: 'c1', canal: 'telegram', usuario: 'dono', conversa: 'dono', texto: 'gere o áudio', metadata: undefined, iniciadoEm: desligou, retomadas: 0 };
        const aviso = ReinicioDoProcesso.planoDaVolta(agora, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [turno])
            .avisos.find(a => a.destino.conversa === 'dono')?.texto ?? '';
        const linhas = aviso.split('\n');
        assert(linhas.length === 3 && /^▶️ Voltei/.test(linhas[0]) && /^↩️ Fui reiniciado/.test(linhas[1]), 'volta, retomada e fuso, nessa ordem', linhas);
        assert(/^Horário desta máquina: /.test(linhas[linhas.length - 1]) && (aviso.match(/Horário desta máquina/g) ?? []).length === 1, 'o fuso uma vez, na última linha', aviso);
        const soVolta = ReinicioDoProcesso.planoDaVolta(agora, dono, { iniciadoEm: desligou, desligadoEm: desligou, motivo: 'SIGINT' }, [])
            .avisos[0]?.texto ?? '';
        assert(/Horário desta máquina: /.test(soVolta.split('\n').pop() ?? '') && (soVolta.match(/Horário desta máquina/g) ?? []).length === 1, 'só a volta: o fuso no fim, uma vez', soVolta);
    }

    console.log('\n=== S538-5 — relato: etapa repetida depois de um partial ===');
    {
        const etapa = (id: string, resumo: string, status: string) => ({ id, description: 'interno', resumoParaOUsuario: resumo, status, fallbackSteps: [] }) as unknown as PlanStep;
        const plano = [etapa('s1', 'Anotar a lição técnica', 'pending'), etapa('s2', 'Enviar o resumo', 'pending')];
        const parcial = { planStepId: 's1', result: 'partial', executedAt: 60_000 };
        const relato = montarRelatoDeProgresso({ currentPlan: plano, attempts: [parcial] } as unknown as Goal, 0, 0, 120_000);
        assert(!/Concluído desde o último aviso: Anotar/.test(relato) && /▶ Agora: Anotar a lição técnica\./.test(relato),
            'a etapa ainda pendente é só a atual, não concluída', relato);
        // O que o 'partial' cobria (23/10/2026) continua: a etapa que terminou conta, também pela tentativa.
        const feito = [{ ...plano[0], status: 'completed' } as PlanStep, plano[1]];
        const depois = montarRelatoDeProgresso({ currentPlan: feito, attempts: [parcial] } as unknown as Goal, 0, 0, 120_000);
        assert(/Concluído desde o último aviso: Anotar a lição técnica\./.test(depois) && /▶ Agora: Enviar o resumo\./.test(depois),
            'concluída (sem executedAt, pela tentativa parcial): conta', depois);
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S538 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    // O MemoryManager deixa temporizadores vivos (o S537 também encerra assim).
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
