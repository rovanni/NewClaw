/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — P1.1
 * Artefatos entregues em goals anteriores não aparecem no Q1 do goal seguinte
 *
 * HIPÓTESE ORIGINAL:
 *   Goal A entrega arquivo → contexto não inclui o artefato → Goal B não sabe que foi entregue
 *
 * ARQUITETURA ATUAL (Strategy B — auditoria jun/2026):
 *   - ArtifactDeliveryRegistry removido (dead code, 8 bugs críticos)
 *   - sentArtifacts (Set<string>) é a fonte de verdade para dedup intra-goal
 *   - SessionManager.deliveredArtifacts provê contexto cognitivo cross-goal para o LLM
 *   - SessionContext.getDeliveredArtifactsBlock() injeta artefatos no prompt do AgentLoop
 *
 * Execução: npx ts-node src/__tests__/regression/P1_1_ArtifactPersistence_CrossGoal.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string): void {
    if (condition) {
        console.log(`  ✅ ${message}`);
        passed++;
    } else {
        console.error(`  ❌ FALHOU: ${message}`);
        failed++;
    }
}

// ── Teste 1: GoalExecutionLoop.contextualize() inclui artefatos entregues ──────

console.log('\n=== P1.1 — GoalExecutionLoop.contextualize() usa delivered artifacts ===');

const goalExecLoopPath = path.join(process.cwd(), 'src', 'loop', 'GoalExecutionLoop.ts');
const contextualizeSource = (() => {
    try {
        const content = fs.readFileSync(goalExecLoopPath, 'utf-8');
        const start = content.indexOf('private async contextualize(');
        if (start < 0) return '';
        const end = content.indexOf('\n    private ', start + 100);
        return end > start ? content.slice(start, end) : content.slice(start, start + 3000);
    } catch {
        return '';
    }
})();

if (contextualizeSource) {
    console.log(`  → Tamanho do método contextualize: ${contextualizeSource.length} chars`);

    const hasDeliveredArtifactsCall = contextualizeSource.includes('getDeliveredArtifactsBlock') ||
        contextualizeSource.includes('deliveredArtifacts');

    assert(
        hasDeliveredArtifactsCall,
        'contextualize() inclui artefatos entregues via sessionManager.getDeliveredArtifactsBlock()'
    );

    const hasSemSearch = contextualizeSource.includes('semanticSearch') || contextualizeSource.includes('memory.search');
    const hasFailureHints = contextualizeSource.includes('buildContextHint') || contextualizeSource.includes('toolsTried');
    const hasSkillDiscovery = contextualizeSource.includes('discoverSkills') || contextualizeSource.includes('SKILL-DISCOVERY');

    assert(hasSemSearch, 'contextualize() tem: busca semântica na memória');
    assert(hasFailureHints, 'contextualize() tem: hints de falhas passadas');
    // ADR-059, incremento 4 (17/12/2026): o planejador escolhe as skills na lista de títulos; a "descoberta" por gatilho saiu.
    assert(!hasSkillDiscovery, 'contextualize() NÃO escolhe skill por gatilho (ADR-059, incremento 4)');
}

// ── Teste 2: SessionContext injeta artefatos entregues no prompt do AgentLoop ───

console.log('\n=== P1.1 — SessionContext.ts usa getDeliveredArtifactsBlock ===');

const sessionContextPath = path.join(process.cwd(), 'src', 'session', 'SessionContext.ts');
const sessionContextSource = (() => {
    try { return fs.readFileSync(sessionContextPath, 'utf-8'); } catch { return ''; }
})();

if (sessionContextSource) {
    const hasDeliveredBlock = sessionContextSource.includes('getDeliveredArtifactsBlock');
    assert(hasDeliveredBlock, 'SessionContext.ts injeta artefatos entregues no contexto do LLM');
}

// ── Teste 3: ArtifactDeliveryRegistry não existe mais (Strategy B) ───────────

console.log('\n=== P1.1 — ArtifactDeliveryRegistry removido (Strategy B) ===');

const registryPath = path.join(process.cwd(), 'src', 'core', 'ArtifactDeliveryRegistry.ts');
assert(
    !fs.existsSync(registryPath),
    'ArtifactDeliveryRegistry.ts removido — dead code confirmado em auditoria jun/2026'
);

// ── Teste 4: sentArtifacts tem callback onArtifactDelivered (Correção 1) ───────

console.log('\n=== P1.1 — GoalExecutionLoop tem onArtifactDelivered callback (Correção 1) ===');

const goalExecLoopFull = (() => {
    try { return fs.readFileSync(goalExecLoopPath, 'utf-8'); } catch { return ''; }
})();

if (goalExecLoopFull) {
    assert(
        goalExecLoopFull.includes('onArtifactDelivered'),
        'GoalExecutionLoop usa onArtifactDelivered para receber notificação do DELIVERY-GUARD'
    );
    assert(
        goalExecLoopFull.includes('DELIVERY-GUARD-REGISTERED'),
        'GoalExecutionLoop loga DELIVERY-GUARD-REGISTERED quando callback é acionado'
    );
    // "Correção 2 (S10-PARTIAL)" REMOVIDA em 17/08/2026 (achado real, goal_1786897254318_i6lzp,
    // 16/08/2026 — ver S246_PartialOutcome_DeferredSendNotMarkedSent.test.ts): marcava em
    // sentArtifacts todo artefato em cycleResult.deferredSends quando um step caía para
    // 'partial' — mas deferredSends só existe para envios AGENDADOS (deferSendDocument, reason=
    // goal_execution_policy), nunca para entregas reais confirmadas (essas usam
    // onArtifactDelivered, callback inteiramente separado — testado acima). Marcar um artefato
    // meramente agendado como "já enviado" bloqueava a correção evidence-based no despacho final
    // (resolveArtifactPathFromEvidence, S163) e causou falha real de entrega. Este teste (P1.1)
    // checava só a PRESENÇA da string "S10-PARTIAL" no arquivo — passava mesmo após a remoção,
    // porque o comentário explicando a remoção também cita o nome. Substituído pela checagem
    // negativa correta, que já vive em S246 (fonte única — não duplicada aqui).
    assert(
        !/for\s*\(\s*const sendArgs of cycleResult\.deferredSends\s*\)\s*\{[\s\S]{0,200}trackArtifact\(/.test(goalExecLoopFull),
        'GoalExecutionLoop NÃO marca deferredSends (meramente agendados) como sentArtifacts em nenhum case do switch — nem success, nem partial (ver S246)'
    );
}

// ── Teste 5: agentLoopTypes.ts declara onArtifactDelivered no ChannelContext ───

console.log('\n=== P1.1 — ChannelContext tem onArtifactDelivered ===');

const channelContextPath = path.join(process.cwd(), 'src', 'loop', 'agentLoopTypes.ts');
const channelContextSource = (() => {
    try { return fs.readFileSync(channelContextPath, 'utf-8'); } catch { return ''; }
})();

if (channelContextSource) {
    assert(
        channelContextSource.includes('onArtifactDelivered'),
        'ChannelContext declara onArtifactDelivered? (Correção 1)'
    );
}

// ── RELATÓRIO ─────────────────────────────────────────────────────────────────

console.log(`\n${'─'.repeat(60)}`);
console.log(`P1.1 RESULTADO:`);
console.log(`  ✅ Passou: ${passed}`);
console.log(`  ❌ Falhou: ${failed}`);
console.log(`\nARQUITETURA ATUAL:`);
console.log(`  1. sentArtifacts (Set<string>) — fonte de verdade de dedup intra-goal`);
console.log(`  2. onArtifactDelivered callback — DELIVERY-GUARD → sentArtifacts (Correção 1)`);
console.log(`  3. S10-PARTIAL — REMOVIDO em 17/08/2026 (conflava "agendado" com "enviado", ver S246)`);
console.log(`  4. SessionManager.deliveredArtifacts — contexto cognitivo cross-goal para LLM`);
console.log(`  5. ArtifactDeliveryRegistry — REMOVIDO (Strategy B, auditoria jun/2026)`);

// Sinaliza a falha ao runner (exit code): sem isto o contador `failed` era só texto e o teste não conseguia falhar (auditoria 10/10/2026).
if (failed > 0) process.exitCode = 1;
