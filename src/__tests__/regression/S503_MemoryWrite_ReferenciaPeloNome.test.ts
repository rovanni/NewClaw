/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S503 (29/11/2026)
 *
 * VPS, 16/11/2026: `memory_write` update com id="Carro de Luciano - Peugeot 208 Allure 2014 vermelho" — o NOME exato de um
 * nó (o id era "carro_de_luciano_peugeot_208_a_<timestamp>") — falhou com "não encontrado". VPS, 21/11/2026: connect/update
 * com slugs inventados ("skill_transcricao_videos_1744594391", "skill_pipeline_transcricao_videos") para o nó "Pipeline de
 * transcrição de vídeos (…)", e reinforce sem id. Nos dois dias o modelo só acertou depois de listar com memory_admin.
 * Causa: memory_search e o contexto mostram ao modelo o NOME do nó, nunca o id (o id foi escondido em 03/05/2026), e o
 * memory_write só aceitava id.
 *
 * Agora a referência a um nó (id, from, to, merge_ids) aceita o id ou o nome exato de UM nó. Nome repetido em dois nós, ou
 * nada encontrado, vira erro com as candidatas e os ids — o agente escolhe, nada é adivinhado. A confirmação de apagar
 * (ADR-028) resolve do mesmo jeito: apagar pelo nome continua pedindo confirmação. A trava da identidade do dono vale
 * também quando ela é alcançada pelo nome.
 *
 * REGRESSÃO SE: update/connect/reinforce/delete pelo nome exato falhar; nome de dois nós escolher um deles; id inventado
 * não listar as candidatas com id; delete pelo nome passar sem confirmação; ou o nó do dono travado mudar pelo nome.
 *
 * Execução: npx ts-node src/__tests__/regression/S503_MemoryWrite_ReferenciaPeloNome.test.ts
 */
import Database from 'better-sqlite3';
import { MemoryManager } from '../../memory/MemoryManager';
import { MemoryWriteTool } from '../../tools/memory_write';
import { EmbeddingService } from '../../memory/EmbeddingService';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const CARRO = { id: 'carro_de_luciano_peugeot_208_a_1794882282971', type: 'infrastructure' as const, name: 'Carro de Luciano - Peugeot 208 Allure 2014 vermelho', content: 'Peugeot 208 Allure 2014, vermelho.' };
const PIPELINE = { id: 'pipeline_de_transcri_o_de_v_d_1795294000000', type: 'skill' as const, name: 'Pipeline de transcrição de vídeos (yt-dlp + ffmpeg + whisper.cpp)', content: 'DUAS CAMADAS: baixar com yt-dlp, extrair o áudio com ffmpeg e transcrever com whisper.cpp.' };

function montar(owner?: unknown): { db: any; mm: MemoryManager; tool: MemoryWriteTool } {
    const db = new (Database as any)(':memory:');
    new EmbeddingService(db);
    const mm = new MemoryManager(db, 'http://mock-ollama:11434');
    mm.addNode({ ...CARRO });
    mm.addNode({ ...PIPELINE });
    return { db, mm, tool: new MemoryWriteTool(mm, owner as never) };
}

async function main(): Promise<void> {
    const embedOrig = process.env.EMBED_MODEL;
    delete process.env.EMBED_MODEL;   // sem modelo de embedding: nenhuma chamada de rede
    try {
        console.log('\n=== S503-1 — update pelo nome exato (VPS, 16/11): atualiza o nó, não cria outro ===');
        {
            const { db, mm, tool } = montar();
            const antes = (db.prepare('SELECT COUNT(*) n FROM memory_nodes').get() as { n: number }).n;
            const r = await tool.execute({ action: 'update', id: CARRO.name, content: 'Peugeot 208 Allure 2014, vermelho, placa trocada em novembro.' });
            assert(r.success === true, 'update com o nome exato do nó → sucesso', r);
            assert(mm.getNode(CARRO.id)?.content === 'Peugeot 208 Allure 2014, vermelho, placa trocada em novembro.', 'o conteúdo do nó certo mudou');
            assert((db.prepare('SELECT COUNT(*) n FROM memory_nodes').get() as { n: number }).n === antes, 'nenhum nó novo');
            const r2 = await tool.execute({ action: 'update', id: '  carro de luciano - peugeot 208 allure 2014 VERMELHO ', content: 'x' });
            assert(r2.success === true, 'nome com outra caixa e espaços nas pontas também resolve', r2);
        }

        console.log('\n=== S503-2 — id inventado (VPS, 21/11): erro lista a candidata com o id ===');
        {
            const { tool } = montar();
            const r = await tool.execute({ action: 'connect', from: 'user_identity', to: 'skill_transcricao_videos_1744594391', relation: 'uses' });
            assert(r.success === false, 'nó inexistente continua falhando (nada é adivinhado)', r);
            const r2 = await tool.execute({ action: 'update', id: 'skill_pipeline_transcricao_videos', content: 'x' });
            assert(r2.success === false && (r2.error ?? '').includes(`"${PIPELINE.name}" (id: ${PIPELINE.id})`),
                'o erro do slug inventado cita o nó parecido com nome e id', r2.error);
            const r3 = await tool.execute({ action: 'update', id: 'zzz_qualquer_coisa', content: 'x' });
            assert(r3.success === false && /memory_search/.test(r3.error ?? ''), 'sem nada parecido, o erro diz para buscar com memory_search', r3.error);
        }

        console.log('\n=== S503-3 — connect e reinforce pelo nome ===');
        {
            const { mm, tool } = montar();
            const r = await tool.execute({ action: 'connect', from: CARRO.name, to: PIPELINE.name, relation: 'related_to' });
            assert(r.success === true, 'connect com os dois nomes exatos → sucesso', r);
            assert(mm.getRelatedNodes(CARRO.id).some(n => n.id === PIPELINE.id), 'a ligação foi gravada entre os ids reais');
            const r2 = await tool.execute({ action: 'reinforce', id: PIPELINE.name, outcome: 'success', context: 'transcreveu o vídeo' });
            assert(r2.success === true, 'reinforce com o nome exato → sucesso', r2);
            const r3 = await tool.execute({ action: 'reinforce', outcome: 'success' });
            assert(r3.success === false && /nome exato/.test(r3.error ?? ''), 'reinforce sem id diz que aceita o nome', r3.error);
        }

        console.log('\n=== S503-4 — nome de dois nós: não escolhe, lista os dois ===');
        {
            const { mm, tool } = montar();
            mm.addNode({ id: 'carro_copia_2', type: 'fact', name: CARRO.name, content: 'outro registro' });
            const r = await tool.execute({ action: 'update', id: CARRO.name, content: 'mudou?' });
            assert(r.success === false, 'nome repetido → erro', r);
            assert((r.error ?? '').includes(CARRO.id) && (r.error ?? '').includes('carro_copia_2'), 'o erro cita os dois ids', r.error);
            assert(mm.getNode(CARRO.id)?.content === CARRO.content && mm.getNode('carro_copia_2')?.content === 'outro registro', 'nenhum dos dois mudou');
        }

        console.log('\n=== S503-5 — apagar pelo nome continua pedindo confirmação (ADR-028) ===');
        {
            const { mm, tool } = montar();
            const c = tool.confirmacaoDoDono({ action: 'delete', id: CARRO.name });
            assert(c !== null && c.detalhes.some(d => d.includes(CARRO.name)), 'delete pelo nome → pede confirmação, descrevendo o nó', c);
            const cm = tool.confirmacaoDoDono({ action: 'merge', id: PIPELINE.name, merge_ids: [CARRO.name] });
            assert(cm !== null && cm.detalhes.length === 2, 'merge pelos nomes → pede confirmação com os dois nós', cm);
            const r = await tool.execute({ action: 'delete', id: CARRO.name });
            assert(r.success === true && !mm.getNode(CARRO.id), 'confirmado, o delete pelo nome apaga o nó certo', r);
        }

        console.log('\n=== S503-6 — identidade do dono travada não muda pelo nome ===');
        {
            let bloqueios = 0;
            const owner = { isLocked: () => true, logBlockedOverwrite: () => { bloqueios++; } };
            const { mm, tool } = montar(owner);
            mm.addNode({ id: 'user_identity', type: 'identity', name: 'Dona do Teste', content: 'Nome oficial: Dona do Teste' });
            const r = await tool.execute({ action: 'update', id: 'Dona do Teste', content: 'Nome oficial: Outra Pessoa' });
            assert(r.success === false && bloqueios === 1, 'update pelo nome do dono → bloqueado pela trava', r);
            assert(mm.getNode('user_identity')?.content === 'Nome oficial: Dona do Teste', 'o nó do dono não mudou');
        }

        console.log('\n=== S503-7 — o id continua funcionando ===');
        {
            const { mm, tool } = montar();
            const r = await tool.execute({ action: 'update', id: CARRO.id, content: 'pelo id' });
            assert(r.success === true && mm.getNode(CARRO.id)?.content === 'pelo id', 'update pelo id → sucesso', r);
        }
    } finally {
        if (embedOrig === undefined) delete process.env.EMBED_MODEL; else process.env.EMBED_MODEL = embedOrig;
    }

    console.log(`\nS503 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    // Saída explícita, como no S240/S481: o MemoryManager deixa temporizadores próprios que seguram o processo.
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('S503 erro inesperado:', e); process.exit(1); });
