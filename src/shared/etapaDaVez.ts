/**
 * Qual etapa do plano está na vez. Fonte única (S580): o loop escolhe por aqui, e a retomada depois da aprovação, o relato de
 * progresso e o contrato público dizem a mesma etapa. Módulo-folha: não importa nada além dos tipos.
 */
import type { PlanStep } from './domainTypes';

/**
 * Ferramentas de entrega cujo sucesso encerra o turno. Fonte única — ver `ToolRegistry.isTerminalDelivery()`, que a reexporta.
 *
 * Contém apenas ferramentas que EXISTEM. Até 07/08/2026 as listas duplicadas traziam também
 * `send_image` e `send_video`, que não têm arquivo em `src/tools/` nem registro: entradas mortas,
 * herdadas por cópia. Se alguma delas passar a existir, acrescentar aqui — em um lugar só.
 * `S209` falha se um nome desta lista não tiver a tool correspondente.
 */
export const TERMINAL_DELIVERY_TOOLS: readonly string[] = ['send_audio', 'send_document'];

export function etapaDeEntrega(etapa: Pick<PlanStep, 'toolName'>): boolean {
    return !!etapa.toolName && TERMINAL_DELIVERY_TOOLS.includes(etapa.toolName);
}

/**
 * A primeira etapa pendente que não é entrega; só com entregas pendentes, a primeira delas. As entregas ficam para o fim
 * porque só saem depois da conferência do objetivo.
 */
export function etapaDaVez(plano: readonly PlanStep[] | undefined): PlanStep | undefined {
    const pendentes = (plano ?? []).filter(s => s.status === 'pending');
    return pendentes.find(s => !etapaDeEntrega(s)) ?? pendentes[0];
}
