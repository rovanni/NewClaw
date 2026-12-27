import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { errorMessage } from '../shared/errors';
import { linhaDaExecucao } from '../shared/argumentosDaChamada';
import { podeMudarOAmbiente } from './exec_command';

/** A conexão abriu e caiu antes da resposta: o pedido pode ter chegado. Os outros códigos (recusa, DNS) são de antes dela. */
const CAIU_DEPOIS_DE_ABRIR = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/** ADR-028: a chamada no recibo do objetivo. Só o endereço, sem o que vem depois do `?`, onde muitas APIs levam a chave. */
function execucaoDaChamada(args: Record<string, unknown>, metodo: string, url: string, fim: string): Pick<ToolResult, 'execucao'> {
    if (!podeMudarOAmbiente('api_request', args)) return {};
    const u = new URL(url);
    return { execucao: linhaDaExecucao('Chamada', `${metodo} ${u.origin}${u.pathname}`, fim) };
}

export class ApiRequestTool implements ToolExecutor {
    name = 'api_request';
    description = 'Faz chamadas HTTP genéricas para APIs externas, webhooks ou serviços gRPC/REST, além do backend local (http://localhost:3090/api/memory...).';
    parameters = {
        type: 'object',
        properties: {
            method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], description: 'Método HTTP' },
            url: { type: 'string', description: 'URL completa do endpoint (ex: https://api.github.com/... ou http://localhost:3090/api/...)' },
            body: { type: 'string', description: 'String JSON com os dados do corpo (Apenas para POST/PUT)' },
            headers: { type: 'string', description: 'Headers opcionais em formato JSON (string) caso precise passar autenticação (Bearer Token, Auth)' },
            timeout: { type: 'number', description: 'Teto opcional em ms para receber a resposta inteira. Sem ele, não há teto.' }
        },
        required: ['method', 'url']
    };

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const method = args.method?.toUpperCase() || 'GET';
        // `endpoint` (apelido não declarado) saiu em 19/11/2026: campo fora do esquema é recusado antes (validateToolArgs).
        let url = args.url || '';
        try {
            if (!url) return { success: false, output: '', error: 'URL não fornecida.' };

            // Trata chamadas em legado para o backend local se o modelo omitir o hostname
            if (url.startsWith('/')) {
                url = `http://localhost:3090${url}`;
            }

            const options: RequestInit = {
                method,
                headers: { 'Content-Type': 'application/json' }
            };
            // Teto só quando pedido (ADR-056, D4: a fonte usa 15 s). Sem ele, o comportamento de antes: sem teto.
            const prazoMs = Number(args.timeout) > 0 ? Number(args.timeout) : undefined;
            if (prazoMs !== undefined) options.signal = AbortSignal.timeout(prazoMs);

            if (args.headers) {
                try {
                    const extraHeaders = typeof args.headers === 'string' ? JSON.parse(args.headers) : args.headers;
                    options.headers = { ...options.headers, ...extraHeaders };
                } catch { /* ignorar warn error parse headers */ }
            }

            if (args.body && (method === 'POST' || method === 'PUT')) {
                options.body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
            }

            const res = await fetch(url, options);
            const data = await res.text();

            if (!res.ok) {
                return {
                    success: false,
                    output: '',
                    error: `HTTP Error ${res.status}: ${data}`,
                    statusHttp: res.status,
                    ...execucaoDaChamada(args, method, url, `respondeu com erro ${res.status}`),
                };
            }

            return {
                success: true,
                output: data,
                statusHttp: res.status,
                ...execucaoDaChamada(args, method, url, ''),
            };
        } catch (error) {
            const e = error as { name?: string; cause?: { code?: unknown } };
            if (e?.name === 'TimeoutError') {
                return { success: false, output: '', error: `Sem resposta dentro do teto de ${Number(args.timeout)} ms (timeout).`, prazoEsgotado: true, ...execucaoDaChamada(args, method, url, 'sem resposta') };
            }
            // O fetch do Node põe o código do sistema em `cause` ("fetch failed" sozinho não diz se foi recusa, DNS ou queda).
            const codigo = typeof e?.cause?.code === 'string' ? e.cause.code : undefined;
            return {
                success: false,
                output: '',
                error: `Network Error: ${errorMessage(error)}${codigo ? ` (${codigo})` : ''}`,
                ...(codigo ? { erroDeRede: codigo } : {}),
                ...(codigo && CAIU_DEPOIS_DE_ABRIR.has(codigo) ? execucaoDaChamada(args, method, url, 'sem resposta') : {}),
            };
        }
    }
}
