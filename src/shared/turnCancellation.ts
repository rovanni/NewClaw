/**
 * Cancelamento do TURNO (botão "Parar" / /cancelar) — módulo-folha, sem dependência de nenhum componente.
 *
 * Achado real (10/10/2026, log de produção): o "Parar" chegou 4 s depois do pedido, ainda na extração/roteador/suficiência
 * — fase em que não existe goal nem turno do agente. Quem sabia cancelar (o goal ativo, a chamada em curso do AgentLoop)
 * não achou nada, o pedido seguiu, criou o goal e rodou por minutos. O cancelamento precisa valer para o turno INTEIRO e
 * alcançar qualquer chamada ao modelo que ele esteja fazendo, em qualquer componente — sem passar o sinal à mão por
 * dezenas de assinaturas.
 *
 * O turno guarda o seu sinal aqui (AsyncLocalStorage); `ProviderFactory.chatWithFallback` o combina com o sinal que a
 * chamada já tinha. Cancelar aborta a chamada em voo na hora, de qualquer componente (planejador, juízes, agente…).
 */
import { AsyncLocalStorage } from 'async_hooks';

// ADR-027 (23/10/2026): saiu o PRAZO FINAL do objetivo (executarComPrazo / prazoDoTurno) — o objetivo não tem mais relógio,
// e nada do que ele executa herda um teto de duração.
const contexto = new AsyncLocalStorage<{ signal?: AbortSignal; aguardarComandos?: boolean; conversa?: string; passo?: PassoDoObjetivo }>();

/** O passo de objetivo em que o código atual roda (para o diagnóstico das chamadas ao modelo). */
export interface PassoDoObjetivo { goalId: string; stepId?: string }

/**
 * ADR-040: roda `fn` como um passo de objetivo — toda chamada ao modelo feita dentro dele (o sub-turno do agente, inclusive)
 * sai no log `[LLM-CALL]` com `goal=`/`step=`. Antes a do agente não levava, e a medição de tokens não separava conversa
 * direta de passo de objetivo (17/11/2026).
 */
export function executarNoPasso<T>(passo: PassoDoObjetivo, fn: () => Promise<T>): Promise<T> {
    return contexto.run({ ...contexto.getStore(), passo }, fn);
}

/** O passo de objetivo em que o código atual roda; `undefined` fora de um. */
export function passoDoTurno(): PassoDoObjetivo | undefined {
    return contexto.getStore()?.passo;
}

/** Roda `fn` dentro do turno: toda chamada ao modelo feita por ela (e pelo que ela dispara) enxerga o sinal.
 * `conversa`: a chave da conversa do turno (`canal:usuário`) (ADR-033: o modelo que respondeu fica registrado por conversa). */
export function executarNoTurno<T>(signal: AbortSignal, fn: () => Promise<T>, conversa?: string): Promise<T> {
    return contexto.run({ ...contexto.getStore(), signal, ...(conversa ? { conversa } : {}) }, fn);
}

/**
 * Roda `fn` como parte da conversa (`canal:usuário`), mantendo o resto do contexto. Para o que não entra por uma mensagem: o
 * objetivo retomado por uma aprovação, a tarefa agendada (ADR-061: o resultado guardado tem sempre uma conversa dona).
 */
export function executarNaConversa<T>(conversa: string, fn: () => Promise<T>): Promise<T> {
    return contexto.run({ ...contexto.getStore(), conversa }, fn);
}

/** A conversa do turno em que o código atual roda; `undefined` fora de um turno. */
export function conversaDoTurno(): string | undefined {
    return contexto.getStore()?.conversa;
}

/**
 * Roda `fn` exigindo que comandos AGUARDEM o fim (ADR-025): um passo direto do objetivo não tem um modelo para acompanhar um
 * comando em segundo plano — ele espera o comando terminar (enquanto trabalha).
 */
export function executarAguardandoComandos<T>(fn: () => Promise<T>): Promise<T> {
    return contexto.run({ ...contexto.getStore(), aguardarComandos: true }, fn);
}

/** O código atual precisa aguardar o fim dos comandos (passo direto do objetivo)? */
export function aguardarComandos(): boolean {
    return contexto.getStore()?.aguardarComandos === true;
}

/** O sinal do turno em que o código atual roda; `undefined` fora de um turno (tarefa de fundo, teste, CLI). */
export function sinalDoTurno(): AbortSignal | undefined {
    return contexto.getStore()?.signal;
}

/** Um sinal que dispara quando QUALQUER um dos dois dispara. Sem dependência de `AbortSignal.any` (Node mais antigo). */
export function combinarSinais(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
    if (!a) return b;
    if (!b || a === b) return a;
    const c = new AbortController();
    if (a.aborted || b.aborted) { c.abort(); return c.signal; }
    const aborta = (): void => c.abort();
    a.addEventListener('abort', aborta, { once: true });
    b.addEventListener('abort', aborta, { once: true });
    return c.signal;
}
