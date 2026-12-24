/**
 * ToolRegistry — Registro centralizado de tools com enable/disable
 */

import { ToolExecutor, ToolResult, ConfirmacaoDoDono, avisoDoTrecho } from '../loop/agentLoopTypes';
import { createLogger } from '../shared/AppLogger';
import { argumentoComMarca, registrarSigilosos, semSigilosos } from '../shared/argumentosDaChamada';
import { ehNomeGeradoPeloCofre, resolverMarcadores, mascararProfundo } from '../shared/segredos';
import { guardarResultado } from '../memory/ResultadosDeFerramenta';
import { permissionRegistry } from './PermissionRegistry';
import { isReadOnlyExecCommand } from '../tools/exec_command';
import { createHash } from 'crypto';
import * as fs from 'fs';
const log = createLogger('Toolregistry');

/**
 * Ferramentas de entrega cujo sucesso encerra o turno. Fonte única — ver `isTerminalDelivery()`.
 *
 * Contém apenas ferramentas que EXISTEM. Até 07/08/2026 as listas duplicadas traziam também
 * `send_image` e `send_video`, que não têm arquivo em `src/tools/` nem registro: entradas mortas,
 * herdadas por cópia. Se alguma delas passar a existir, acrescentar aqui — em um lugar só.
 * `S209` falha se um nome desta lista não tiver a tool correspondente.
 */
export const TERMINAL_DELIVERY_TOOLS: readonly string[] = ['send_audio', 'send_document'];

/**
 * Ferramentas cujo `output` já é texto pronto para o usuário — não uma leitura/dump operacional
 * que precisa de síntese antes de virar resposta. Fonte única, consumida por dois caminhos de
 * entrega independentes que precisam da MESMA resposta a "posso entregar isto cru?":
 * `AgentLoop.runSynthesisAndFallbackPhase()` (bypass de síntese pós-loop) e
 * `GoalExecutionLoop.buildResult()` (fallback de `finalOutput` quando não há resumo do
 * validador). Até 14/08/2026 só o primeiro consultava isto (a constante vivia local ali) — o
 * segundo usava `lastSuccess.output` sem checar a identidade da tool, e por isso podia entregar
 * cru o dump operacional de `web_navigate`/`web_search` (URL, "Modo de navegacao: html-fallback",
 * "Resultados encontrados: 0") como se fosse a resposta final. Evidência real, 14/08/2026,
 * goal_1786759205879_fmpwq: `StepSemanticValidator` promoveu esse dump a "success" e o usuário
 * recebeu o texto de diagnóstico da ferramenta, não uma resposta.
 *
 * Pertinência de conjunto (`Este valor pertence a este enum?`) é pergunta determinística —
 * `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md` lista exatamente esse tipo de
 * checagem como apropriada a determinismo, e cita `TERMINAL_DELIVERY_TOOLS.includes()` (acima)
 * como contra-exemplo legítimo do mesmo formato. Curada manualmente, não descoberta por
 * heurística: `weather`/`crypto_analysis` produzem prosa/tabela finais por design; qualquer tool
 * nova entra aqui só por decisão explícita, nunca por inferência sobre o formato do output.
 */
export const DIRECT_DELIVERABLE_TOOLS: readonly string[] = ['weather', 'crypto_analysis'];

/**
 * Fonte única (issue 059) de "esta etapa/tentativa produz texto que o usuário pode ler como resposta?": a etapa do
 * próprio agente (sem toolName no plano; `'agentloop'` no attempt) ou uma tool de `DIRECT_DELIVERABLE_TOOLS`.
 * Consumidores: `pickBestAvailableContent` (o que entregar) e `findResponseContractGap` (o plano consegue responder?)
 * — as duas perguntas precisam da MESMA resposta, senão o plano é admitido com uma etapa cuja saída nunca é entregue.
 * Pertinência de conjunto: pergunta estrutural.
 */
export function producesUserReadableText(toolName: string | undefined): boolean {
    return toolName === undefined || toolName === 'agentloop' || DIRECT_DELIVERABLE_TOOLS.includes(toolName);
}

/** Forma mínima e já convencionada de `tool.parameters` (JSON-Schema-like) — cada tool declara a
 *  sua (ex: `memory_write.ts`), nunca tipada em `ToolExecutor` porque cada tool tem seu próprio
 *  formato de `properties`. Só o suficiente pra validação estrutural abaixo. */
interface ToolArgsSchema {
    required?: string[];
    properties?: Record<string, ToolArgsProp>;
    additionalProperties?: boolean | object;
}

/** Um campo do esquema. Campo `object` com `properties` é conferido por dentro do mesmo jeito (ADR-046, D9). */
interface ToolArgsProp extends ToolArgsSchema {
    type?: unknown;
    enum?: string[];
    description?: string;
}

/** Nome do tipo JSON de um valor, como o esquema o escreve. */
function tipoJson(valor: unknown): string {
    if (valor === null) return 'null';
    if (Array.isArray(valor)) return 'array';
    if (typeof valor === 'number') return Number.isInteger(valor) ? 'integer' : 'number';
    return typeof valor;
}

/** Como o tipo aparece na mensagem de recusa, para o modelo corrigir a chamada. */
const NOME_DO_TIPO: Record<string, string> = {
    string: 'texto (string)', number: 'número', integer: 'número inteiro', boolean: 'true ou false',
    object: 'objeto', array: 'lista', null: 'null', undefined: 'nada',
};

/** O valor tem o tipo declarado? `number` aceita inteiro. Tipo que não é um dos seis do JSON Schema não é conferido. */
function temOTipo(valor: unknown, tipo: string): boolean | undefined {
    const real = tipoJson(valor);
    if (tipo === 'number') return real === 'number' || real === 'integer';
    if (['string', 'integer', 'boolean', 'object', 'array'].includes(tipo)) return real === tipo;
    return undefined;
}

/**
 * Valida `args` contra o schema declarativo da própria tool (`tool.parameters`) ANTES do
 * despacho — checagem puramente estrutural ("este campo existe?", "este valor pertence a este
 * enum?"), nunca interpretação de significado (`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`,
 * mesma categoria de `TERMINAL_DELIVERY_TOOLS.includes()` acima). Retorna `null` quando tudo bate.
 *
 * Achado real (issue 043, campanha "sistema não utilizável", 22/09/2026): nenhum ponto de
 * despacho (`ProactiveRecovery.tryWithRetry`, usado por `GoalExecutionLoop`) validava isto antes
 * de chamar `tool.execute()` — um campo obrigatório ausente/vazio (ex: `memory_write` chamado sem
 * `action` nem `content`, que juntos decidiriam a ação) só era descoberto DENTRO da própria tool,
 * depois de já ter consumido um round-trip completo de LLM, com uma mensagem de erro
 * (`Ação "" inválida`) que não lista os valores aceitos nem orienta o replanejador — o goal ficou
 * preso reformulando repetidamente sem se corrigir. Esta checagem intercepta o caso ANTES da
 * chamada, com uma mensagem que já lista os valores aceitos.
 *
 * Deliberadamente NÃO reimplementa o "resolver de parâmetro via evidência" que já existe em
 * `AgentLoop.executeFastPath` (`resolveMissingParameterFromEvidence`) — aquilo é uma estratégia de
 * RECUPERAÇÃO (tenta preencher o valor ausente antes de desistir), isto aqui é só a VALIDAÇÃO
 * estrutural que deveria ter barrado o despacho de qualquer forma. São responsabilidades
 * diferentes: uma tenta consertar, a outra apenas constata.
 */
/**
 * Os argumentos de uma ferramenta, tirados do esquema dela (`tool.parameters`), para o planejador: um campo por linha,
 * com a descrição do esquema. Campo obrigatório leva `*`; texto é o tipo implícito; os outros tipos e o enum aparecem; o
 * campo de um objeto aninhado vem com o caminho (`params.message`).
 * Ex.: `action* (create|list) — Ação: …` / `params.coins: lista — crypto: moedas…`.
 *
 * ADR-046, D10 (08/12/2026): o planejador recebia uma lista de esquemas escrita à mão, sem o `schedule`, e inventou os
 * campos dele em todas as tentativas do teste real (`title`, `datetime`, `timezone`…). A fonte é o esquema que o
 * `validateToolArgs` confere: o que o planejador lê e o que o despacho cobra não divergem. A descrição vai junto
 * (Informação Completa para Decidir): só com os nomes, o teste real gravou "hoje às 01:03" como `time: "01:03"`, que é
 * todo dia — o formato da data única está na descrição do `time`.
 */
export function argumentosDoEsquema(parameters: unknown, prefixo = ''): string[] {
    const schema = parameters as ToolArgsSchema | undefined;
    const props = schema?.properties ?? {};
    const obrigatorios = Array.isArray(schema?.required) ? schema.required : [];
    const linhas: string[] = [];
    for (const [nome, prop] of Object.entries(props)) {
        let s = prefixo + nome + (obrigatorios.includes(nome) ? '*' : '');
        const tipo = typeof prop.type === 'string' ? prop.type : undefined;
        if (prop.enum?.length) s += ` (${prop.enum.join('|')})`;
        else if (tipo && tipo !== 'string') s += `: ${NOME_CURTO_DO_TIPO[tipo] ?? tipo}`;
        if (prop.description) s += ` — ${prop.description}`;
        linhas.push(s);
        if (prop.properties) linhas.push(...argumentosDoEsquema(prop, `${prefixo}${nome}.`));
    }
    return linhas;
}

const NOME_CURTO_DO_TIPO: Record<string, string> = {
    number: 'número', integer: 'número inteiro', boolean: 'true/false', object: 'objeto', array: 'lista',
};

/**
 * O histórico mostra ao modelo a marca no lugar do valor sigiloso. Copiada para uma chamada nova, seria digitada na página.
 * O mesmo com o nome do segredo sem o marcador em volta: em 24/12/2026 um modelo digitou "senha_2" no campo da senha, duas vezes.
 * `comSegredos` recusa sempre, em qualquer caminho.
 */
function recusaDoSigiloso(tool: Partial<ToolExecutor>, args: Record<string, unknown>): string | null {
    const comNome = tool.argumentosSigilosos?.find(n => ehNomeGeradoPeloCofre(args?.[n]));
    if (comNome) {
        return `Campo "${comNome}": "${args[comNome]}" é o nome de um segredo do cofre, não é o valor. Nada foi feito. ` +
            `Use o marcador inteiro: <SEGREDO:${String(args[comNome]).toLowerCase()}>. O NewClaw o troca pelo valor ao executar.`;
    }
    const campo = argumentoComMarca(args ?? {}, tool.argumentosSigilosos);
    return campo
        ? `Campo "${campo}": o texto recebido é a marca que o registro põe no lugar do valor, não é o valor. Nada foi feito. ` +
            'Use o valor do pedido do usuário ou o marcador <SEGREDO:nome>; sem nenhum dos dois, pergunte ao usuário.'
        : null;
}

export function validateToolArgs(tool: { parameters?: unknown }, args: Record<string, unknown>): string | null {
    const recusa = recusaDoSigiloso(tool as Partial<ToolExecutor>, args);
    if (recusa) return recusa;
    const schema = tool.parameters as ToolArgsSchema | undefined;
    if (!schema) return null;
    return conferirObjeto(schema, args ?? {}, null);
}

/**
 * Confere um objeto contra o esquema dele. `campo` é `null` para os argumentos da ferramenta e o nome do campo para um
 * objeto aninhado, que só muda o começo das mensagens. ADR-046, D9 (08/12/2026): o `params` do `schedule` era um objeto
 * sem campos declarados, o modelo gravou `summary` e `mensagem` em vez de `message`, e o disparo nunca leu o texto.
 */
function conferirObjeto(schema: ToolArgsSchema, args: Record<string, unknown>, campo: string | null): string | null {
    const required = Array.isArray(schema.required) ? schema.required : [];
    const properties = schema.properties ?? {};
    const nomeDe = (f: string) => (campo ? `${campo}.${f}` : f);

    // Decisão da operadora (19/11/2026), generalizando o S489: campo que a ferramenta não declara recusa a chamada inteira.
    // Antes ele era ignorado sem aviso — o `schedule` recebeu `frequency: "weekly"`/`day: "monday"` e gravou uma tarefa
    // diária. Só vale para esquema que declara `properties` (mesmo vazio) e não abre `additionalProperties`: sem a lista,
    // não há como saber o que é desconhecido.
    if (schema.properties && (schema.additionalProperties === undefined || schema.additionalProperties === false)) {
        const aceitos = Object.keys(properties);
        const desconhecidos = Object.keys(args).filter(k => !aceitos.includes(k));
        if (desconhecidos.length > 0) {
            if (campo) {
                return `Campos que "${campo}" não tem: ${desconhecidos.join(', ')}. Nada foi feito. ` +
                    (aceitos.length > 0 ? `Campos aceitos em "${campo}": ${aceitos.join(', ')}.` : `"${campo}" não recebe campo nenhum.`);
            }
            return `Campos que esta ferramenta não tem: ${desconhecidos.join(', ')}. Nada foi feito. ` +
                (aceitos.length > 0 ? `Campos aceitos: ${aceitos.join(', ')}.` : 'Ela não recebe campo nenhum.');
        }
    }

    for (const field of required) {
        const value = args[field];
        // '' conta como ausente: nenhum enum/valor de negócio legítimo deste projeto é uma string
        // vazia — é sempre o resultado de um fallback que não tinha valor real pra usar (ver
        // memory_write.ts:112, causa raiz real deste achado).
        if (value === undefined || value === null || value === '') {
            const prop = properties[field];
            const options = prop?.enum ? ` Valores aceitos: ${prop.enum.join(', ')}.` : '';
            const desc = prop?.description ? ` (${prop.description})` : '';
            return `Campo obrigatório "${nomeDe(field)}" ausente ou vazio.${desc}${options}`;
        }
    }

    for (const [field, value] of Object.entries(args)) {
        const prop = properties[field];
        // Produção VPS 30/11/2026: "Me lembra de pagar o Mercado Pago dia 03/12" — o `schedule` recebeu `params` como
        // objeto quando o esquema pedia texto JSON (depois a ADR-046 passou o esquema para objeto). O objeto chegou ao
        // `.run()` do better-sqlite3, que o lê como parâmetros nomeados, e a chamada caiu com "Too few parameter values were
        // provided" cinco vezes; o replanejamento passou 14 minutos lendo o código-fonte atrás da causa. Tipo diferente do
        // declarado recusa a chamada, dizendo o tipo esperado e o recebido. `null` num campo opcional conta como ausente (o
        // obrigatório já foi cobrado acima).
        const tipos = typeof prop?.type === 'string' ? [prop.type] : Array.isArray(prop?.type) ? prop.type.filter((t): t is string => typeof t === 'string') : [];
        if (tipos.length > 0 && value !== null && value !== undefined) {
            const conferidos = tipos.map(t => temOTipo(value, t));
            if (conferidos.every(c => c === false)) {
                const esperado = tipos.map(t => NOME_DO_TIPO[t] ?? t).join(' ou ');
                return `Campo "${nomeDe(field)}" precisa ser ${esperado}; veio ${NOME_DO_TIPO[tipoJson(value)] ?? tipoJson(value)}. Nada foi feito.` +
                    (prop?.description ? ` (${prop.description})` : '');
            }
        }
        if (prop?.enum && typeof value === 'string' && value !== '' && !prop.enum.includes(value)) {
            return `Valor "${value}" inválido para "${nomeDe(field)}". Valores aceitos: ${prop.enum.join(', ')}.`;
        }
        if (prop?.properties && tipoJson(value) === 'object') {
            const dentro = conferirObjeto(prop, value as Record<string, unknown>, nomeDe(field));
            if (dentro) return dentro;
        }
    }

    return null;
}

interface ToolEntry {
    tool: ToolExecutor;
    enabled: boolean;
    dangerous: boolean;  // ex: exec_command
}

/**
 * ADR-061: guarda o resultado inteiro, já mascarado, antes que qualquer consumidor o corte, e diz ao agente onde ele está
 * quando a própria ferramenta cortou. Fica na mesma fronteira dos segredos porque é a única por onde todo despacho passa.
 * Não guarda: o que uma ferramenta de entrega enviou (o conteúdo já é a mensagem ou o arquivo) e o estado de um comando que
 * ainda roda (não é o resultado dele). Falha ao gravar não muda o resultado da ferramenta: é dita ao agente e vai ao log.
 */
function comResultadoGuardado(ferramenta: string, pedido: unknown, bruto: unknown): unknown {
    if (!bruto || typeof bruto !== 'object' || typeof (bruto as ToolResult).output !== 'string') return bruto;
    const { textoInteiro, ...r } = bruto as ToolResult;
    if (TERMINAL_DELIVERY_TOOLS.includes(ferramenta) || r.processoEmAndamento !== undefined) return r;
    const visto = r.output || r.error || '';
    const inteiro = textoInteiro?.texto ?? visto;
    const { referencia, falhou } = guardarResultado({ ferramenta, pedido, texto: inteiro, incompleto: textoInteiro?.incompleto, mostrado: visto.length });
    const cortado = inteiro.length > visto.length && !textoInteiro?.jaDizComoContinuar;
    const nota = !cortado ? ''
        : referencia ? `\n${avisoDoTrecho(visto.length, referencia)}`
        : falhou ? '\n[o sistema não conseguiu guardar o resultado inteiro: o que foi cortado não pode ser lido depois]' : '';
    return { ...r, ...(nota && r.output ? { output: r.output + nota } : {}), ...(referencia ? { resultado: referencia } : {}) };
}

const EMBRULHADA = Symbol('comSegredos');
const embrulhos = new WeakMap<ToolExecutor, ToolExecutor>();

/**
 * ADR-019: a ferramenta como os despachos a enxergam. Os argumentos chegam com <SEGREDO:nome> (o modelo nunca viu o
 * valor) e só aqui, no instante da execução, o marcador vira o valor do cofre; o que a ferramenta devolve volta
 * mascarado — um `cat` de um arquivo de configuração não devolve a senha ao modelo, ao trace nem ao log. Um ponto só
 * para os três despachos (AgentLoop, ProactiveRecovery, WorkflowEngine). Idempotente: embrulhar duas vezes não resolve
 * duas vezes. O resto da ferramenta (nome, parâmetros, setContext…) passa intacto.
 */
export function comSegredos(tool: ToolExecutor): ToolExecutor {
    if ((tool as unknown as Record<symbol, boolean>)[EMBRULHADA]) return tool;
    const pronto = embrulhos.get(tool);
    if (pronto) return pronto;
    const proxy = new Proxy(tool, {
        get(alvo, prop) {
            if (prop === EMBRULHADA) return true;
            if (prop === 'execute') {
                return async (args: Record<string, unknown>, ...resto: unknown[]) => {
                    const recusa = recusaDoSigiloso(alvo, args);
                    if (recusa) return { success: false, output: '', error: recusa, argumentosRecusados: true };
                    const entrada = alvo.guardaOMarcador ? args : resolverMarcadores(args);   // S463: memória guarda o marcador
                    const resultado = await (alvo.execute as (...a: unknown[]) => Promise<unknown>).call(alvo, entrada, ...resto);
                    return comResultadoGuardado(alvo.name, semSigilosos(alvo.name, args, alvo.argumentosSigilosos), mascararProfundo(resultado));
                };
            }
            const v = Reflect.get(alvo, prop, alvo);
            return typeof v === 'function' ? v.bind(alvo) : v;
        },
    });
    embrulhos.set(tool, proxy);
    return proxy;
}

/**
 * A versão de uma ferramenta é o CÓDIGO que a implementa, medido — nunca um número escrito à mão que alguém esquece de
 * subir. O hash do arquivo do módulo que exporta a classe da ferramenta (o carregado de fato: .ts no desenvolvimento,
 * .js compilado em produção); sem achar o módulo, o hash do texto da própria classe/função. Mudou o código, mudou a
 * versão — é o que a ReflectionMemory usa para não atribuir à ferramenta consertada as falhas da anterior (ADR-022).
 */
function medirVersao(tool: ToolExecutor): string {
    const hash = (texto: string) => createHash('sha256').update(texto).digest('hex').slice(0, 12);
    const construtor = (tool as object).constructor;
    if (construtor && construtor !== Object) {
        for (const mod of Object.values(require.cache)) {
            if (!mod?.filename || !mod.exports) continue;
            const exportados = typeof mod.exports === 'object' || typeof mod.exports === 'function' ? Object.values(mod.exports as object) : [];
            if (mod.exports === construtor || exportados.includes(construtor)) {
                try { return hash(fs.readFileSync(mod.filename, 'utf-8')); } catch { break; }
            }
        }
        return hash(String(construtor));
    }
    return hash(`${String(tool.execute)}
${JSON.stringify(tool.parameters ?? {})}`);
}

export class ToolRegistryClass {
    private tools: Map<string, ToolEntry> = new Map();
    private versoes = new Map<string, string>();

    /** Versão MEDIDA do código da ferramenta (hash, memorizado por processo); `undefined` se a ferramenta não existe aqui. */
    versao(name: string): string | undefined {
        const entry = this.tools.get(name);
        if (!entry) return undefined;
        let v = this.versoes.get(name);
        if (!v) { v = medirVersao(entry.tool); this.versoes.set(name, v); }
        return v;
    }

    register(tool: ToolExecutor, options?: { dangerous?: boolean }): void {
        if (this.tools.has(tool.name)) {
            log.warn(`Tool "${tool.name}" already registered, skipping duplicate.`);
            return;
        }
        registrarSigilosos(tool.name, tool.argumentosSigilosos);
        this.tools.set(tool.name, {
            tool,
            enabled: true,
            dangerous: options?.dangerous || false
        });
    }

    get(name: string): ToolExecutor | undefined {
        const entry = this.tools.get(name);
        return entry?.enabled ? comSegredos(entry.tool) : undefined;
    }

    getAll(): ToolEntry[] {
        return Array.from(this.tools.values()).map(e => ({ ...e }));
    }

    getEnabled(): ToolExecutor[] {
        return Array.from(this.tools.values())
            .filter(e => e.enabled)
            .map(e => comSegredos(e.tool));
    }

    enable(name: string): boolean {
        const entry = this.tools.get(name);
        if (entry) { entry.enabled = true; return true; }
        return false;
    }

    disable(name: string): boolean {
        const entry = this.tools.get(name);
        if (entry) { entry.enabled = false; return true; }
        return false;
    }

    isEnabled(name: string): boolean {
        return this.tools.get(name)?.enabled || false;
    }

    isDangerous(name: string): boolean {
        return this.tools.get(name)?.dangerous || false;
    }

    /**
     * Ponto ÚNICO da pergunta "esta tool encerra o turno?".
     *
     * Uma ferramenta de entrega bem-sucedida termina o turno, e o `output` dela vira a resposta que
     * chega ao canal (`docs/ARCHITECTURE/FERRAMENTAS_DE_ENTREGA.md` §2). O `AgentLoop` consulta isso
     * em três pontos distintos de encerramento; antes desta consolidação, a lista estava escrita
     * literalmente nos três, idêntica — a próxima ferramenta de entrega provavelmente entraria em um
     * ou dois deles. É a mesma razão que levou `requiresAuthorization()` para cá (`ADR-005` §4.1):
     * regra copiada diverge na primeira mudança.
     *
     * **Não confundir com `TERMINAL_TOOLS` do `CMIBuffer`**, que é outro conceito: lá a lista marca
     * "conclusão de workflow" para decidir corte de chunk na memória conversacional, e por isso
     * inclui `write`/`edit`, que não encerram turno nenhum. As duas listas divergem de propósito.
     *
     * Achado registrado em
     * `docs/analises-arquiteturais/INVESTIGACAO_TERMINO_DE_TURNO_E_FATOS_DE_ENTREGA_2026-08-07.md`.
     */
    isTerminalDelivery(name: string): boolean {
        return TERMINAL_DELIVERY_TOOLS.includes(name);
    }

    /**
     * Ponto ÚNICO da pergunta "este resultado encerra o turno agora?" (`ADR-007`).
     *
     * Encerrar o turno numa ferramenta de entrega é uma **otimização**: evita uma ida a mais ao LLM
     * quando não há nada a dizer além do conteúdo. Quando a tool devolve um fato sobre a entrega,
     * essa ida é exatamente o que falta — sem ela não existe quem verbalize o fato no idioma da
     * conversa, e o Core teria que escrever a frase, reintroduzindo o texto fixo em português que
     * `FERRAMENTAS_DE_ENTREGA.md` §5 existe para remover.
     *
     * Por isso a regra combinada mora aqui e não nos três pontos de encerramento do `AgentLoop`:
     * espalhada, ela divergiria — foi exatamente o que aconteceu com a lista de ferramentas
     * terminais antes da Sprint 025.
     */
    endsTurn(name: string, result: ToolResult): boolean {
        return this.isTerminalDelivery(name)
            && result.success
            && !(result.deliveryFacts && result.deliveryFacts.length > 0);
    }

    /**
     * Ponto ÚNICO da pergunta "esta chamada precisa de autorização humana?" (ADR-005).
     *
     * Existe aqui, e não dentro de um caminho de execução, porque a promessa do modo SAFE é do
     * sistema inteiro: `AgentLoop` (turno conversacional) e `GoalExecutionLoop` (step de plano)
     * consultam esta mesma função. Enquanto a regra morava no AgentLoop, um `exec_command`
     * planejado executava sem gate nenhum em modo SAFE — reproduzido em execução real
     * (04/08/2026, `docs/decisoes/ADR-005_ONDE_VIVE_O_GATE_DE_ACAO_PERIGOSA.md`).
     *
     * Decide por nome de tool, flag `dangerous` do registro, modo operacional, análise
     * estrutural do comando e a declaração da própria tool de que a chamada apaga dado do
     * usuário (ADR-028) — nunca por texto de interface ou mensagem traduzida.
     *
     * Chamada que o esquema recusa não pede (ADR-005 §11): ela não vai rodar, e o clique da pessoa seria por nada. `false`
     * aqui não é licença para executar: todo despacho confere o esquema antes de `tool.execute()` e devolve o motivo.
     */
    requiresAuthorization(name: string, args: Record<string, unknown>): boolean {
        const tool = this.tools.get(name)?.tool;
        if (tool && validateToolArgs(tool as unknown as { parameters?: unknown }, args)) return false;
        // ADR-028: apagar dado do usuário pede confirmação em TODOS os modos — inclusive DEVELOPER/GOD, cujo
        // `auto_approve_exec` diz respeito a comandos, não à memória dela.
        if (this.confirmacaoDoDono(name, args)) return true;
        return this.isDangerous(name)
            && !isReadOnlyExecCommand(name, args)
            && !permissionRegistry.can('auto_approve_exec');
    }

    /**
     * ADR-028: o que esta chamada apagaria (a tool responde — só ela sabe), ou `null`. Falha ao descrever fecha o
     * portão: pede confirmação com uma descrição genérica em vez de deixar passar sem perguntar.
     */
    confirmacaoDoDono(name: string, args: Record<string, unknown>): ConfirmacaoDoDono | null {
        const tool = this.tools.get(name)?.tool;
        if (!tool?.confirmacaoDoDono) return null;
        try {
            // Mascarado como o resultado da execução (ADR-019): a descrição traz conteúdo de nó, que vai ao canal e à sessão.
            return mascararProfundo(tool.confirmacaoDoDono(args));
        } catch (err) {
            log.warn(`[ADR-028] ${name}: não consegui descrever o que a chamada apagaria (${err instanceof Error ? err.message : String(err)}) — pedindo confirmação mesmo assim`);
            return { acao: `Usar ${name} (pode apagar dados)`, detalhes: [] };
        }
    }

    has(name: string): boolean {
        return this.tools.has(name);
    }

    unregister(name: string): boolean {
        this.versoes.delete(name);
        return this.tools.delete(name);
    }

    getStatus(): Array<{ name: string; description: string; enabled: boolean; dangerous: boolean }> {
        return Array.from(this.tools.entries()).map(([name, entry]) => ({
            name,
            description: entry.tool.description,
            enabled: entry.enabled,
            dangerous: entry.dangerous
        }));
    }
}

export const ToolRegistry = new ToolRegistryClass();
export type ToolRegistryType = InstanceType<typeof ToolRegistryClass>;