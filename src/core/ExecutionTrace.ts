/**
 * ExecutionTrace — Rastreabilidade do loop do agente
 * 
 * Registra cada step do raciocínio: decisão, tool calls, resultados, tempo, custo.
 * Emite eventos via EventEmitter para o dashboard SSE.
 */

import { EventEmitter } from 'events';
import type { AgentFSMTransition } from '../loop/AgentFSM';
import { semSigilosos } from '../shared/argumentosDaChamada';

export type StepType = 'decision' | 'tool_call' | 'tool_result' | 'llm_call' | 'llm_response' | 'fsm_transition' | 'intent_classification' | 'protocol_violation' | 'protocol_recovery' | 'error' | 'final';

export interface TraceStep {
    step: number;
    type: StepType;
    timestamp: number;
    data: Record<string, any>;
    durationMs?: number;
}

export interface ExecutionTrace {
    id: string;
    correlationId?: string;
    sessionId: string;
    userInput: string;
    startTime: number;
    endTime?: number;
    totalDurationMs?: number;
    steps: TraceStep[];
    decision?: string;
    taskType?: string;
    confidence?: number;
    provider?: string;
    finalResponse?: string;
    status: 'running' | 'completed' | 'error' | 'max_iterations' | 'timeout' | 'cancelled';
    /** FSM state transitions capturados durante este trace — espelho de FSMHistoryStore para consulta in-memory */
    stateTransitions?: AgentFSMTransition[];
}

class ExecutionTraceManager extends EventEmitter {
    private traces: Map<string, ExecutionTrace> = new Map();
    private recentTraces: ExecutionTrace[] = [];
    private maxRecent = 50;

    startTrace(sessionId: string, userInput: string, correlationId?: string): ExecutionTrace {
        const id = `trace_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const trace: ExecutionTrace = {
            id,
            correlationId,
            sessionId,
            userInput,
            startTime: Date.now(),
            steps: [],
            status: 'running'
        };
        this.traces.set(id, trace);
        this.emit('trace_start', trace);
        return trace;
    }

    addStep(trace: ExecutionTrace, type: StepType, data: Record<string, any>, durationMs?: number): void {
        const step: TraceStep = {
            step: trace.steps.length + 1,
            type,
            timestamp: Date.now(),
            // O rastro vai ao painel, aos juízes e ao pedido de aprovação gravado: sem o valor sigiloso.
            data: type === 'tool_call' ? { ...data, input: semSigilosos(String(data.tool), data.input) } : data,
            durationMs
        };
        trace.steps.push(step);

        // Espelha transições FSM em stateTransitions para consulta in-memory
        if (type === 'fsm_transition' && data['from'] && data['to'] && data['event']) {
            if (!trace.stateTransitions) trace.stateTransitions = [];
            trace.stateTransitions.push({
                from: data['from'],
                to: data['to'],
                event: data['event'],
                at: data['at'] ?? new Date().toISOString(),
                meta: data['meta'],
            } as AgentFSMTransition);
        }

        this.emit('trace_step', { traceId: trace.id, step });
    }

    completeTrace(trace: ExecutionTrace, status: ExecutionTrace['status'], finalResponse?: string): void {
        trace.endTime = Date.now();
        trace.totalDurationMs = trace.endTime - trace.startTime;
        trace.status = status;
        if (finalResponse) trace.finalResponse = finalResponse;

        // Move to recent and cleanup
        this.recentTraces.unshift(trace);
        if (this.recentTraces.length > this.maxRecent) {
            this.recentTraces.pop();
        }
        this.traces.delete(trace.id);

        this.emit('trace_complete', trace);
    }

    getRecentTraces(limit: number = 20): ExecutionTrace[] {
        return this.recentTraces.slice(0, limit);
    }

    getActiveTrace(id: string): ExecutionTrace | undefined {
        return this.traces.get(id);
    }

    /** Um rastro por id, em andamento ou entre os recentes já concluídos (ADR-017: trajetória dos sub-turnos de um goal). */
    getTrace(id: string): ExecutionTrace | undefined {
        return this.traces.get(id) ?? this.recentTraces.find(t => t.id === id);
    }

    getStats(): { totalTraces: number; avgDurationMs: number; byStatus: Record<string, number>; byProvider: Record<string, number> } {
        const all = this.recentTraces;
        const byStatus: Record<string, number> = {};
        const byProvider: Record<string, number> = {};
        let totalDuration = 0;

        for (const t of all) {
            byStatus[t.status] = (byStatus[t.status] || 0) + 1;
            if (t.provider) byProvider[t.provider] = (byProvider[t.provider] || 0) + 1;
            totalDuration += t.totalDurationMs || 0;
        }

        return {
            totalTraces: all.length,
            avgDurationMs: all.length > 0 ? Math.round(totalDuration / all.length) : 0,
            byStatus,
            byProvider
        };
    }
}

// Singleton
export const traceManager = new ExecutionTraceManager();
