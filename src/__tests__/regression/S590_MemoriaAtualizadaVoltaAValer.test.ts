/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S590 (28/12/2026)
 *
 * Memória que o agente atualiza volta a valer, projeto não vence, e o que já foi arquivado não é arquivado de novo.
 *
 * INCIDENTE (produção, 28/12/2026): o nó de um projeto em andamento venceu 3 dias depois de criado (domínio `active_context`).
 * O agente o atualizou três vezes e respondeu "atualizado", mas ele continuou EXPIRED, fora da busca. E cada turno regravava os
 * mesmos 108 nós já arquivados.
 *
 * REGRESSÃO SE: update deixar nó vencido ou arquivado fora da memória; o prazo contar da criação e não da última atualização;
 * projeto voltar a ganhar prazo; fato passageiro deixar de vencer; ou o segundo ciclo de governança arquivar, decair ou
 * reforçar de novo o que o primeiro já tratou.
 *
 * Execução: npx ts-node src/__tests__/regression/S590_MemoriaAtualizadaVoltaAValer.test.ts
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryManager } from '../../memory/MemoryManager';
import { MemoryGovernor } from '../../memory/MemoryGovernor';
import { MemoryWriteTool } from '../../tools/memory_write';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's590-'));
    const memory = new MemoryManager(path.join(dir, 't.db'));
    const db = memory.getDatabase();
    const gov = new MemoryGovernor(memory);
    const tool = new MemoryWriteTool(memory);
    const linha = (id: string) => db.prepare('SELECT * FROM memory_nodes WHERE id = ?').get(id) as Record<string, any>;
    const criar = (id: string, type: string, content: string, domain?: string) => {
        memory.addNode({ id, type, name: id, content, confidence: 0.8 } as any);
        if (domain) memory.getFacade().setNodeDomain(id, domain);
    };
    const envelhecer = (id: string, dias: number) => db.prepare(`UPDATE memory_nodes SET created_at = datetime('now', ?), updated_at = datetime('now', ?) WHERE id = ?`).run(`-${dias} days`, `-${dias} days`, id);

    console.log('\n🧪 S590 — memória atualizada volta a valer\n');

    criar('fato_passageiro', 'fact', 'Hoje o servidor de testes está fora do ar', 'active_context');
    criar('projeto_vivo', 'project', 'Montar o acompanhamento de editais da biblioteca', 'active_context');
    criar('projeto_vencido', 'project', 'Catalogar as gravações antigas do coral', 'active_context');
    db.prepare(`UPDATE memory_nodes SET expires_at = datetime('now','-9 days'), lifecycle_state = 'EXPIRED' WHERE id = 'projeto_vencido'`).run();
    for (const id of ['fato_passageiro', 'projeto_vivo', 'projeto_vencido']) envelhecer(id, 12);
    gov.setDefaultTTLs(); gov.expireNodes();
    assert(linha('fato_passageiro').lifecycle_state === 'EXPIRED', 'fato passageiro parado há 12 dias vence', linha('fato_passageiro'));
    assert(linha('projeto_vivo').expires_at === null && linha('projeto_vivo').lifecycle_state !== 'EXPIRED', 'projeto não ganha prazo');
    assert(linha('projeto_vencido').expires_at === null && linha('projeto_vencido').lifecycle_state !== 'EXPIRED', 'projeto que tinha vencido por esse prazo volta');

    const r = await tool.execute({ action: 'update', id: 'fato_passageiro', content: 'O servidor de testes voltou hoje' });
    assert(r.success && linha('fato_passageiro').lifecycle_state !== 'EXPIRED', 'update de nó vencido o traz de volta', r);
    gov.setDefaultTTLs(); gov.expireNodes();
    const f = linha('fato_passageiro');
    assert(f.lifecycle_state !== 'EXPIRED' && new Date(`${f.expires_at.replace(' ', 'T')}Z`).getTime() > Date.now() + 2 * 86400_000, 'e o prazo recomeça da atualização, não da criação', f);

    console.log('\nArquivado');
    memory.addNode({ id: 'fraco', type: 'fact', name: 'fraco', content: 'A irmã da pessoa mora em outra cidade', confidence: 0.2 } as any);
    criar('dup_a', 'fact', 'a reunião do conselho acontece toda primeira quinta do mês na sala azul do prédio');
    criar('dup_b', 'fact', 'a reunião do conselho acontece toda primeira quinta do mês na sala azul do prédio');
    const g1 = gov.runGovernanceCycle();
    assert(g1.nodesArchived >= 1 && String(JSON.parse(linha('fraco').metadata).archived) === 'true', 'primeiro ciclo arquiva o nó fraco', g1);
    assert(g1.conflictsResolved >= 1, 'e resolve a duplicata', g1);
    db.prepare(`UPDATE memory_nodes SET last_updated = datetime('now','-10 days') WHERE id = 'fraco'`).run();
    const antes = linha('fraco');
    const mantido = ['dup_a', 'dup_b'].map(linha).find(n => String(JSON.parse(n.metadata || '{}').archived) !== 'true')!;
    const g2 = gov.runGovernanceCycle();
    assert(g2.nodesArchived === 0 && g2.conflictsResolved === 0, 'segundo ciclo não arquiva nem resolve de novo', g2);
    assert(linha('fraco').confidence === antes.confidence && linha('fraco').last_updated === antes.last_updated, 'o arquivado não é regravado nem decai', { antes, depois: linha('fraco') });
    assert(linha(mantido.id).confidence === mantido.confidence, 'o mantido não ganha confiança de graça', linha(mantido.id).confidence);

    await tool.execute({ action: 'update', id: 'fraco', content: 'A irmã da pessoa voltou para a cidade' });
    const v = linha('fraco');
    assert(v.confidence > 0.3 && v.type === 'fact' && !JSON.parse(v.metadata || '{}').archived, 'update de nó arquivado devolve tipo, confiança e o tira do arquivo', v);

    const dom = (tool.parameters as any).properties.domain.description as string;
    assert(dom.includes(`vence em ${MemoryGovernor.DEFAULT_TTLS.active_context} dias`), 'o agente sabe que active_context vence', dom);

    memory.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})();
