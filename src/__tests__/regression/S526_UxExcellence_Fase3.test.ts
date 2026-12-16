/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S526 (NewClaw UX Excellence — Fase 3, Etapa 3.1)
 *
 * Deduplicação lógica e substituição de documentos adiados em `GoalExecutionLoop`:
 *   1. `tmp/comparativo_navidrome.md` e `comparativo_navidrome.md` → mesma identidade lógica, apenas 1 entrega (versão mais recente).
 *   2. Replan com novo `originStepId` → envio antigo substituído, sem ressuscitar o antigo via `pendingDeferredSends`.
 *   3. Legenda antiga substituída pela legenda atualizada.
 *   4. Mesmo documento solicitado repetidamente → apenas 1 entrega.
 *   5. Documentos diferentes com basename igual (`cliente_a/relatorio.md` vs `cliente_b/relatorio.md`, `tmp/a/x.md` vs `tmp/b/x.md`) → não elimina.
 *   6. Compatibilidade com comportamentos existentes de `send_document` + execução real com `makeLoop`.
 *
 * Execução: npx ts-node src/__tests__/regression/S526_UxExcellence_Fase3.test.ts
 */

import * as fs from 'fs';
import { ToolRegistry } from '../../core/ToolRegistry';
import { permissionRegistry } from '../../core/PermissionRegistry';
import { OperationalMode } from '../../core/CapabilityMode';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { resolvePath } from '../../utils/crossPlatform';
import { makeLoop, makeGoal, channelContext } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

const mkStep = (id: string, filePath: string, opts: { status?: string; originStepId?: string; caption?: string } = {}) => ({
    id,
    description: `Enviar ${filePath}`,
    toolName: 'send_document',
    toolArgs: { file_path: filePath, ...(opts.caption ? { caption: opts.caption } : {}) },
    status: (opts.status ?? 'pending') as any,
    fallbackSteps: [],
    ...(opts.originStepId ? { originStepId: opts.originStepId } : {}),
} as any);

async function main(): Promise<void> {
    console.log('\n=== S526.1 — tmp/comparativo_navidrome.md e comparativo_navidrome.md compartilham identidade lógica ===');
    {
        const kTmp = GoalExecutionLoop.logicalArtifactKey('tmp/comparativo_navidrome.md');
        const kRoot = GoalExecutionLoop.logicalArtifactKey('comparativo_navidrome.md');
        const kDot = GoalExecutionLoop.logicalArtifactKey('./comparativo_navidrome.md');
        const kOut = GoalExecutionLoop.logicalArtifactKey('output/comparativo_navidrome.md');
        assert(kTmp === 'staging:comparativo_navidrome.md', 'tmp/ gera chave staging:<basename>', kTmp);
        assert(kTmp === kRoot && kRoot === kDot && kDot === kOut, 'tmp/, raiz, ./ e output/ compartilham a mesma identidade lógica', { kTmp, kRoot, kDot, kOut });
        assert(GoalExecutionLoop.hasLogicalArtifact(['tmp/comparativo_navidrome.md'], 'comparativo_navidrome.md') === true,
            'hasLogicalArtifact reconhece que versão da raiz equivale à de tmp/ já entregue');
    }

    console.log('\n=== S526.2 — Replan com novo originStepId substitui envio antigo ===');
    {
        const planoComAntigo = [
            mkStep('step_def_1', 'tmp/comparativo_navidrome.md', { originStepId: 'step_1', caption: 'Versão preliminar' }),
        ];
        const novoDoReplan = [
            mkStep('step_def_2', 'comparativo_navidrome.md', { originStepId: 'step_2', caption: 'Versão final completa' }),
        ];

        const { remaining, supersededPaths } = GoalExecutionLoop.filterSupersededByLogicalArtifact(planoComAntigo, novoDoReplan);
        assert(remaining.length === 0 && supersededPaths.length === 1 && supersededPaths[0] === 'tmp/comparativo_navidrome.md',
            'envio antigo de step_1 é superado pelo novo de step_2 mesmo com originStepId diferente', { remaining, supersededPaths });

        const mantidos = GoalExecutionLoop.pendingDeferredSends(planoComAntigo, novoDoReplan, []);
        assert(mantidos.length === 0, 'pendingDeferredSends não ressuscita envio antigo quando o novo plano já cobre o mesmo artefato lógico', mantidos);
    }

    console.log('\n=== S526.3 — Legenda antiga substituída pela legenda atualizada ===');
    {
        const p1 = mkStep('d1', 'listas_navidrome_rockandroll.md', { originStepId: 's1', caption: '19 de 30 já no servidor' });
        const p2 = mkStep('d2', 'listas_navidrome_rockandroll.md', { originStepId: 's2', caption: '27 de 30 já no servidor' });
        const { remaining } = GoalExecutionLoop.filterSupersededByLogicalArtifact([p1], [p2]);
        const finalPlan = [...remaining, p2];
        assert(finalPlan.length === 1 && finalPlan[0].toolArgs?.caption === '27 de 30 já no servidor',
            'legenda antiga ("19 de 30") substituída pela atualizada ("27 de 30")', finalPlan);

        // Também em pendingDeferredSends quando ambos estavam pendentes no plano anterior
        const mantidos = GoalExecutionLoop.pendingDeferredSends([p1, p2], [], []);
        assert(mantidos.length === 1 && mantidos[0].toolArgs?.caption === '27 de 30 já no servidor',
            'pendingDeferredSends mantém apenas a versão/legenda mais recente entre pendentes duplicados', mantidos);
    }

    console.log('\n=== S526.4 — Mesmo documento solicitado repetidamente → apenas 1 entrega ===');
    {
        const s1 = mkStep('d1', 'tmp/relatorio.md', { originStepId: 's1', caption: 'Rascunho' });
        const s2 = mkStep('d2', './relatorio.md', { originStepId: 's2', caption: 'Revisado' });
        const s3 = mkStep('d3', 'relatorio.md', { originStepId: 's3', caption: 'Final' });
        const mantidos = GoalExecutionLoop.pendingDeferredSends([s1, s2, s3], [], []);
        assert(mantidos.length === 1 && mantidos[0].id === 'd3' && mantidos[0].toolArgs?.caption === 'Final',
            'múltiplas solicitações pendentes convergem para 1 única entrega mais recente', mantidos);

        assert(GoalExecutionLoop.pendingDeferredSends([s3], [], ['tmp/relatorio.md']).length === 0,
            'se tmp/relatorio.md já foi entregue em sentArtifacts, relatorio.md não é reenviado');
    }

    console.log('\n=== S526.5 — Documentos diferentes com basename igual NÃO são eliminados ===');
    {
        const kClienteA = GoalExecutionLoop.logicalArtifactKey('cliente_a/relatorio.md');
        const kClienteB = GoalExecutionLoop.logicalArtifactKey('cliente_b/relatorio.md');
        const kTmpSubA = GoalExecutionLoop.logicalArtifactKey('tmp/projeto_a/relatorio.md');
        const kTmpSubB = GoalExecutionLoop.logicalArtifactKey('tmp/projeto_b/relatorio.md');
        assert(kClienteA !== kClienteB, 'cliente_a/relatorio.md e cliente_b/relatorio.md têm chaves distintas', { kClienteA, kClienteB });
        assert(kTmpSubA !== kTmpSubB, 'tmp/projeto_a/relatorio.md e tmp/projeto_b/relatorio.md têm chaves distintas', { kTmpSubA, kTmpSubB });

        const stepA = mkStep('da', 'cliente_a/relatorio.md', { originStepId: 'sa' });
        const stepB = mkStep('db', 'cliente_b/relatorio.md', { originStepId: 'sb' });
        const { remaining } = GoalExecutionLoop.filterSupersededByLogicalArtifact([stepA], [stepB]);
        assert(remaining.length === 1 && remaining[0].id === 'da',
            'envio de cliente_b/relatorio.md não elimina cliente_a/relatorio.md', remaining);
    }

    console.log('\n=== S526.6 — Compatibilidade + execução real no GoalExecutionLoop (1 entrega com versão mais recente) ===');
    {
        // Preserva completed e descarta planejado sem originStepId (compatibilidade S114/S348)
        const completed = mkStep('dc', 'tmp/comparativo_navidrome.md', { status: 'completed', originStepId: 's1' });
        const novo = mkStep('dn', 'comparativo_navidrome.md', { originStepId: 's2' });
        const { remaining } = GoalExecutionLoop.filterSupersededByLogicalArtifact([completed], [novo]);
        assert(remaining.length === 1 && remaining[0].status === 'completed',
            'step completed nunca é removido pela supersessão', remaining);
        assert(GoalExecutionLoop.pendingDeferredSends([mkStep('p', 'comparativo_navidrome.md')], [], []).length === 0,
            'envio planejado sem originStepId continua não sendo mantido por pendingDeferredSends');

        // Execução real end-to-end com makeLoop
        const tmpFile = resolvePath('tmp/__s526_comparativo.md').resolved;
        const rootFile = resolvePath('__s526_comparativo.md').resolved;
        fs.mkdirSync(resolvePath('tmp').resolved, { recursive: true });
        fs.writeFileSync(tmpFile, 'rascunho 19 de 30', 'utf8');
        fs.writeFileSync(rootFile, 'versao final 27 de 30', 'utf8');

        const sentCalls: Array<{ file_path: string; caption?: string }> = [];
        const origSendDoc = ToolRegistry.get('send_document');
        permissionRegistry.setMode(OperationalMode.DEVELOPER, 'test-s526', true);
        try {
            ToolRegistry.register({
                name: 'send_document',
                description: 'mock send_document S526',
                parameters: {},
                execute: async (args: Record<string, unknown>) => {
                    sentCalls.push({ file_path: String(args.file_path ?? ''), caption: args.caption as string | undefined });
                    return { success: true, output: `Enviado: ${args.file_path}` };
                },
            });

            const { loop, goalStore } = makeLoop({ achieved: true, summary: 'Relatório entregue.' }, { formatoDoMotor: true });
            const oldDeferred = mkStep('s_old', 'tmp/__s526_comparativo.md', { originStepId: 's_prev', caption: '19 de 30' });
            const newDeferred = mkStep('s_new', '__s526_comparativo.md', { originStepId: 's_curr', caption: '27 de 30' });
            const { remaining: cleanOld } = GoalExecutionLoop.filterSupersededByLogicalArtifact([oldDeferred], [newDeferred]);
            const g = makeGoal(goalStore, [...cleanOld, newDeferred]);

            const res = await (loop as any).runLoop(g, channelContext, undefined, 0, 0);
            assert(res.success === true, 'goal conclui com sucesso', res);
            assert(sentCalls.length === 1 && sentCalls[0].file_path === '__s526_comparativo.md' && sentCalls[0].caption === '27 de 30',
                'dispara exatamente 1 send_document com a versão e legenda mais recentes', sentCalls);
        } finally {
            if (origSendDoc) ToolRegistry.register(origSendDoc);
            permissionRegistry.setMode(OperationalMode.SAFE, 'test-s526-restore');
            try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
            try { fs.unlinkSync(rootFile); } catch { /* ignore */ }
        }
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S526 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S526 erro inesperado:', err); process.exit(1); });
