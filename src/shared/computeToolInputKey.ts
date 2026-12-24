import { createHash } from 'crypto';
import { semSigilosos } from './argumentosDaChamada';

/**
 * computeToolInputKey — chave de deduplicação canônica de chamadas de ferramenta
 * (usada por AgentLoop, GoalEvaluator, ProactiveRecovery e StrategyDiversityGuard).
 *
 * Ordena recursivamente chaves de objetos simples para que argumentos equivalentes
 * com propriedades em ordens diferentes produzam a mesma assinatura, preservando
 * ordem de arrays, distinção de tipos, `send_document` por file_path e hash SHA-1
 * quando a chave excede 256 caracteres.
 *
 * O argumento sigiloso entra pela marca (`semSigilosos`): a chave é gravada na tentativa do objetivo. Os argumentos
 * verdadeiros (plano, chamada do modelo) e os já limpos (registro) dão a mesma chave.
 */
const LIMITE_DA_CHAVE = 256;

function canonicalize(value: unknown, seen = new WeakSet<object>()): unknown {
    if (value === null || typeof value !== 'object') {
        if (typeof value === 'bigint') return { __type: 'bigint', value: value.toString() };
        return value;
    }

    if (seen.has(value)) return '[Circular]';

    if (value instanceof Date) {
        return { __type: 'Date', value: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() };
    }
    if (value instanceof RegExp) {
        return { __type: 'RegExp', value: value.toString() };
    }
    if (value instanceof Map) {
        seen.add(value);
        try {
            const entries = Array.from(value.entries())
                .map(([k, v]) => [canonicalize(k, seen), canonicalize(v, seen)] as const);
            return { __type: 'Map', entries };
        } finally {
            seen.delete(value);
        }
    }
    if (value instanceof Set) {
        seen.add(value);
        try {
            return { __type: 'Set', values: Array.from(value.values()).map(v => canonicalize(v, seen)) };
        } finally {
            seen.delete(value);
        }
    }

    if (Array.isArray(value)) {
        seen.add(value);
        try {
            return value.map(item => (item === undefined ? null : canonicalize(item, seen)));
        } finally {
            seen.delete(value);
        }
    }

    const proto = Object.getPrototypeOf(value);
    const isPlainObject = proto === Object.prototype || proto === null;
    if (!isPlainObject) {
        seen.add(value);
        try {
            const out: Record<string, unknown> = { __type: value.constructor?.name || 'Object' };
            for (const key of Object.keys(value).sort()) {
                const prop = (value as Record<string, unknown>)[key];
                if (prop !== undefined) out[key] = canonicalize(prop, seen);
            }
            return out;
        } finally {
            seen.delete(value);
        }
    }

    seen.add(value);
    try {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) {
            const prop = (value as Record<string, unknown>)[key];
            if (prop !== undefined) {
                sorted[key] = canonicalize(prop, seen);
            }
        }
        return sorted;
    } finally {
        seen.delete(value);
    }
}

export function computeToolInputKey(toolName: string, args: unknown): string {
    if (toolName === 'send_document') {
        const a = args as Record<string, unknown> | undefined;
        const filePath = a?.['file_path'] ?? a?.['path'];
        if (typeof filePath === 'string' && filePath.length > 0) {
            return `send_document:${filePath}`;
        }
    }
    const chave = `${toolName}:${JSON.stringify(canonicalize(semSigilosos(toolName, args)))}`;
    if (chave.length <= LIMITE_DA_CHAVE) return chave;
    return `${toolName}:h:${createHash('sha1').update(chave).digest('hex').slice(0, 16)}`;
}
