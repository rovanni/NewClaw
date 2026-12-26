/**
 * Motor único de validação (ADR-014, Sprint M0.2).
 *
 * Executa qualquer tipo registrado em `RegistroDeValidacoes`, sempre do mesmo jeito:
 *   1. confere as entradas obrigatórias — faltou alguma: não avaliável, SEM chamar o modelo;
 *   2. monta o prompt por seções, na mesma ordem para todo tipo (pergunta → pedido → objeto → fontes → contexto da
 *      execução → checklist → observações → formato), com corte só onde o descritor declara, e declarado no prompt;
 *   3. respeita o teto DECISION_PROMPT_MAX_CHARS — não cabe: não avaliável (nunca um veredito sobre um pedaço);
 *   4. chama o modelo do juiz (UMA chave para todos os tipos, `OBSERVER_MODEL`; vazia = modelo padrão do provedor), com
 *      o modo de raciocínio do tipo;
 *   5. lê a saída num formato só e roda as pré-verificações determinísticas declaradas; citação que não está na fonte volta
 *      UMA vez ao mesmo juiz, que a copia de novo ou retira o item — nunca troca o veredito dele;
 *   6. registra tudo no gravador de voo (`validacao_<tipo>`);
 *   7. devolve o veredito padrão e, se o descritor tiver adaptador, o formato do consumidor.
 *
 * O motor não conhece domínio nenhum: nunca há `if (tipo === ...)` aqui. Pergunta, entradas e checklist são do descritor.
 * Princípios: "Informação Completa para Decidir" (garantido pela estrutura) e "determinismo valida / LLM interpreta".
 */
import type { ProviderFactory } from '../core/ProviderFactory';
import { DECISION_PROMPT_MAX_CHARS, silencioDoModeloMs, type CallTelemetry, type FuncaoComNivel, type LLMMessage, type PedidoDeRaciocinio } from '../core/providerTypes';
import { createLogger } from '../shared/AppLogger';
import { combinarSinais, sinalDoTurno } from '../shared/turnCancellation';
import { mascararSegredos } from '../shared/segredos';
import { tetoDoPerfilAuxiliar } from '../shared/auxTimeout';

// ADR-027: no prazo da vez, o modelo conta como "ainda gerando" se chegou um pedaço dentro da MESMA janela de silêncio que
// define travamento na chamada (silencioDoModeloMs, padrão 90 s). Antes era uma janela própria de 10 s: uma pausa de 15–30 s
// depois da fatia (fila do provedor, passagem do raciocínio para a resposta) cortava o juiz como se estivesse travado.
import { PerfilDoJuiz } from './perfilDoJuiz';
import { descreverAgora } from '../shared/dataEHora';
import { descreverAmbienteDeExecucao } from '../shared/ambienteDeExecucao';
import { gravarAvaliacao, novaAvaliacaoId, versaoDoPrompt, INSTRUCAO_FALTOU, INSTRUCAO_DIFICULDADE, type ContextoAvaliacao } from '../shared/evaluatorFlightRecorder';
import {
    RegistroDeValidacoes, lerSaidaDoModelo, agregarPorItens, citacaoExiste, pedacosAusentes, lerCitacoesRefeitas, citacaoDoMesmoAssunto, exigeCitacao, MINIMO_DO_TRECHO,
    type DescritorDeValidacao, type VereditoPadrao, type PapelDaEntrada, type ItemJulgado, type ModoDeRaciocinio,
} from './contratoDeValidacao';

const log = createLogger('ValidationEngine');

/** Fração do tempo restante que o PRIMEIRO modo pode usar antes de o motor tentar o outro (o último modo usa o que sobrar). */
const FATIA_DO_PRIMEIRO_MODO = 0.55;

/** Chave de configuração do modelo do juiz — a mesma para todos os tipos (um juiz só; ver `DescritorDeValidacao.semVeredito`). */
export const CHAVE_DO_MODELO_DO_JUIZ = 'OBSERVER_MODEL';

const ORDEM_DAS_SECOES: PapelDaEntrada[] = ['contexto_do_usuario', 'objeto', 'fonte_de_verdade', 'contexto_da_execucao'];
const TITULO_DA_SECAO: Record<PapelDaEntrada, string> = {
    contexto_do_usuario: 'CONTEXTO DO USUÁRIO (não é evidência — serve para saber o que veio do usuário)',
    objeto: 'O QUE ESTÁ SENDO JULGADO',
    fonte_de_verdade: 'FONTES DE VERDADE (contra o que se julga)',
    contexto_da_execucao: 'CONTEXTO DA EXECUÇÃO',
};

/**
 * A regra completa de citação, SÓ no pedido de nova citação. Medido em 24/12/2026 (75 vereditos em casos certos, modelo de nuvem): 13
 * das 17 falhas eram só de citação — dois pedaços unidos por " / " ou " | ", ou a cópia seguida de um comentário do juiz. Por que não no
 * primeiro pedido: em 25/12/2026, com qualquer menção a lista ali, o juiz passou a JUNTAR afirmações num item só (10 de 42 execuções
 * da lista de músicas, contra 2 de 42 sem ela) e aprovou uma resposta errada — 24 músicas "provadas" por uma linha qualquer.
 * Ausência, contagem e soma: sem dizer o que citar nesses casos, a lista voltava vazia.
 */
const COMO_CITAR = '"trecho" é uma lista de cópias, em geral com UM elemento e no máximo três: o bastante para localizar na fonte o que decide o item, não a prova inteira. Cada elemento é um pedaço CONTÍNUO do original, sem palavra sua (nem conta, nem explicação); pedaços separados são elementos separados, nunca juntados num só. Contagem e soma não têm um trecho único que as prove: copie UMA linha da lista ou tabela que você percorreu. Ausência também não: copie a linha MAIS PARECIDA com o que você deu como ausente.';

export interface ResultadoDaValidacao<T> {
    veredito: VereditoPadrao;
    /** O motor não chegou a um veredito (modelo fora, prazo, saída inválida, acima do teto). */
    semVeredito: boolean;
    /**
     * Como a validação terminou, em código estável: `veredito` | `entrada_ausente` | `acima_do_teto` | `erro` | `saida_invalida` |
     * `llm_<status>` (o modelo não concluiu: timeout, error…). O consumidor que precisa distinguir a falha lê isto — nunca o texto.
     */
    desfecho: string;
    /** A saída crua do modelo (quando houve resposta) — para observabilidade (`TRACE_CONTENT`), nunca para decisão. */
    saidaBruta?: string;
    /** `semVeredito` + a política declarada pelo tipo é bloquear. O consumidor só lê isto — não reescreve a política. */
    deveBloquear: boolean;
    /** Orçamento de tempo que o motor deu ao juiz nesta validação (esticado pelo tamanho do trabalho); ausente se nem chegou a chamar. */
    orcamentoMs?: number;
    /** Saída do adaptador do descritor; sem adaptador, o próprio veredito. */
    adaptado: T;
}

export interface OpcoesDaChamada extends ContextoAvaliacao {
    signal?: AbortSignal;
    /** Modelo desta chamada, no lugar do modelo do juiz configurado (usado pela medição de velocidade na tela). */
    modelo?: string;
}

/** Corte declarado — o modelo precisa distinguir "o dado acaba aqui" de "o sistema cortou aqui". */
function trechoDeclarado(texto: string, limite: number): string {
    if (texto.length <= limite) return texto;
    return `${texto.slice(0, limite)}\n[… trecho: primeiros ${limite} de ${texto.length} caracteres — o corte é do sistema, não do dado]`;
}

/**
 * O pedido de nova citação: os itens, o que não foi achado e a regra. O juiz pode retirar o que marcou (`sustenta: false`), nunca trocar.
 * Medido em 25/12/2026 com 18 afirmações falsas marcadas como certas e mal citadas: sem a pergunta "sustenta", o juiz copiava uma linha
 * qualquer da fonte e 15 das 18 passavam; com ela, 2. Reduz, não elimina: a que cita uma linha parecida ainda passa (números na ADR-014).
 * O número é o da posição do item na resposta do próprio juiz, que está na conversa: uma numeração nova deixava a citação de um item cair
 * em outro.
 */
function pedidoDeNovaCitacao(recusados: ReadonlyArray<{ n: number; it: ItemJulgado }>, fontes: string[]): string {
    const linhas = recusados.map(({ n, it }) => {
        const ausentes = pedacosAusentes(it.trecho ?? '', fontes);
        const fato = ausentes.length ? `não existe nas fontes: ${ausentes.map(a => JSON.stringify(a)).join(', ')}`
            : it.trecho?.trim() ? `${JSON.stringify(it.trecho)} é curta demais para conferir (menos de ${MINIMO_DO_TRECHO} caracteres): copie com o texto em volta`
            : 'veio vazia ou num formato que o sistema não lê (use texto)';
        return `${n}. ${it.item} — você marcou "${it.confere}"; a citação ${fato}`;
    });
    return `O sistema procurou as suas citações nas fontes e estas não foram encontradas como você as escreveu (o número é a posição do item na sua resposta):\n${linhas.join('\n')}\n\n` +
        `Para cada item: procure nas fontes o que ele afirma, copie de novo a citação e diga em "sustenta" se, relendo, as fontes confirmam o que você marcou. ${COMO_CITAR} ` +
        `A citação tem de falar do assunto do item. Não encurte uma citação só para tirar a parte que não existe: se era essa parte que decidia o item, "sustenta" é false. "sustenta": false retira o item (fica sem evidência); não o troca por outro veredito. ` +
        `Se nada nas fontes sustenta o que você marcou, devolva a lista vazia — não ponha outro trecho no lugar.\n` +
        `Responda APENAS com JSON:\n{"itens":[{"n":${recusados[0]?.n ?? 1},"trecho":["..."],"sustenta":true|false}]}`;
}

/**
 * Muda quando o texto do segundo pedido muda, em qualquer dos três motivos de recusa: sem isso, medições de versões diferentes se
 * misturariam no registro.
 */
const VERSAO_DO_SEGUNDO_PEDIDO = versaoDoPrompt(pedidoDeNovaCitacao(['', '1', 'fora da fonte'].map((trecho, i) => ({ n: i + 1, it: { item: '', confere: 'sim', trecho } })), ['1']));

export class ValidationEngine {
    constructor(
        private readonly providerFactory: ProviderFactory,
        readonly registro: RegistroDeValidacoes = new RegistroDeValidacoes(),
        /** Resolve a chave de configuração do modelo do tipo (padrão: variável de ambiente). */
        private readonly resolverModelo: (chave: string) => string | undefined = (chave) => process.env[chave],
        /** O que o motor aprendeu de como cada modelo se comporta como juiz (ADR-016). */
        private readonly perfil: PerfilDoJuiz = new PerfilDoJuiz(),
        /** O relógio do motor (injetável nos testes): a data de hoje entra no prompt de TODOS os tipos. */
        private readonly relogio: () => Date = () => new Date(),
        /** Onde os comandos rodam de verdade (injetável nos testes): entra no prompt de TODOS os tipos, junto da data. */
        private readonly ambiente: () => string = () => descreverAmbienteDeExecucao(),
    ) {}

    /** Modelo do juiz escolhido em tempo de execução (painel: `updateConfig`); vence a variável de ambiente. */
    private modeloDoJuiz?: string;

    /** O ÚNICO ponto que muda o modelo de TODOS os tipos de validação (vazio/undefined = volta à configuração). */
    definirModeloDoJuiz(modelo: string | undefined): void {
        this.modeloDoJuiz = modelo?.trim() || undefined;
    }

    /** Monta o prompt do tipo — exportado para teste e para o gravador (versão do modelo de prompt). */
    montarPrompt(d: DescritorDeValidacao<unknown>, entradas: Record<string, string | undefined>, agora?: Date): string {
        const secoes: string[] = [`Você é um validador. PERGUNTA: ${d.pergunta}`];
        for (const papel of ORDEM_DAS_SECOES) {
            // O pedido do usuário ausente é DECLARADO ao modelo ("(não informado)"), nunca omitido em silêncio: sem a marca, o
            // juiz não sabe se o pedido não existe ou se esqueceram de mostrá-lo (princípio Informação Completa para Decidir).
            const daSecao = d.entradas.filter(e => e.papel === papel && (papel === 'contexto_do_usuario' || (entradas[e.nome] !== undefined && entradas[e.nome] !== '')));
            if (!daSecao.length) continue;
            const corpo = daSecao.map(e => {
                const valor = entradas[e.nome] ? String(entradas[e.nome]) : '(não informado)';
                const texto = e.corteMaxChars !== undefined ? trechoDeclarado(valor, e.corteMaxChars) : valor;
                return `[${e.rotulo}]\n"""\n${texto}\n"""`;
            }).join('\n\n');
            secoes.push(`${TITULO_DA_SECAO[papel]}:\n${corpo}`);
        }
        // Uma pessoa sabe que dia é hoje; o juiz não sabia (relatado por ele no campo "faltou"). Só entra no prompt de verdade —
        // a versão do prompt (gravador de voo) é calculada sem a data, para não mudar todo dia.
        // O ambiente também (Telegram, 15/10/2026): sem ele, o juiz aprovava sintaxe de PowerShell que o exec_command roda no cmd.exe.
        if (agora) secoes.push(`CONTEXTO DO SISTEMA (não é evidência):\nData e hora atuais: ${descreverAgora(agora)}. Use só para julgar datas relativas ("hoje", "há 3 dias") e a plausibilidade de datas.\n${this.ambiente()} Use para julgar se comandos, caminhos e instruções servem a esta máquina.`);
        secoes.push(`CHECKLIST — responda cada item:\n${d.checklist.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);
        if (d.preVerificacoes?.includes('citacao_existe_na_fonte')) {
            // ADR-015: de onde a citação pode vir é declarado pelo tipo (padrão: só as fontes de verdade).
            const deOnde = (d.fontesDaCitacao ?? ['fonte_de_verdade']).map(p => TITULO_DA_SECAO[p].split(' (')[0]).join(' ou ');
            const marcados = (d.citacaoExigidaEm ?? ['sim', 'nao']).map(c => `"${c}"`).join(' ou ');
            secoes.push(`Para cada item marcado ${marcados}, copie em "trecho" um trecho CURTO (até uns 80 caracteres) que o decide, de: ${deOnde}, como está escrito lá. O sistema confere se o trecho existe; diferenças de espaço, aspas, traço e formatação são toleradas — não perca tempo conferindo letra por letra.`);
        }
        secoes.push(`${INSTRUCAO_FALTOU}\n${INSTRUCAO_DIFICULDADE}`);
        // ADR-015: campos extras declarados pelo tipo — pedidos com a instrução do descritor, no mesmo JSON.
        const extras = d.camposExtras ?? [];
        if (extras.length) secoes.push(`CAMPOS ADICIONAIS DA RESPOSTA:\n${extras.map(c => `- "${c.nome}": ${c.instrucao}`).join('\n')}`);
        const camposExtrasJson = extras.map(c => `,"${c.nome}":"..."`).join('');
        secoes.push(`Responda APENAS com JSON — a sua resposta INTEIRA é o objeto abaixo: comece em { e termine em }, sem análise, raciocínio ou comentário antes ou depois. Nos campos "faltou" e "dificuldade", omita a propriedade se não houver algo a relatar; se incluir uma propriedade, escreva uma descrição específica e útil, nunca deixe vazia nem use texto genérico:\n{"estado":"aprovado|reprovado","itens":[{"item":"...","confere":"sim|nao|sem_evidencia","evidencia":"(opcional)","trecho":"(opcional)"}],"confianca":0.0,"motivo":"curto","faltou":"(omita ou descreva a lacuna)","dificuldade":"(omita ou descreva o problema)"${camposExtrasJson}}`);
        return secoes.join('\n\n');
    }

    private modeloDaChamada(opcoes: OpcoesDaChamada): string {
        return opcoes.modelo ?? this.modeloDoJuiz ?? this.resolverModelo(CHAVE_DO_MODELO_DO_JUIZ) ?? '';
    }

    private async tetoDoModelo(modelo: string): Promise<{ chars: number; origem: string }> {
        return typeof this.providerFactory.tetoDeEntrada === 'function'
            ? await this.providerFactory.tetoDeEntrada(modelo || undefined).catch(() => ({ chars: DECISION_PROMPT_MAX_CHARS, origem: 'padrão (falha ao medir)' }))
            : { chars: DECISION_PROMPT_MAX_CHARS, origem: 'padrão' };
    }

    /**
     * O prompt deste tipo, com estas entradas, cabe no teto do juiz? Para quem tem evidência complementar e precisa escolher o que
     * vai — sem isto, acrescentar histórico tirava a conferência inteira ("acima do teto, não avaliável").
     */
    async cabe(tipo: string, entradas: Record<string, string | undefined>, opcoes: OpcoesDaChamada = {}): Promise<boolean> {
        const d = this.registro.obter(tipo);
        if (!d) throw new Error(`Tipo de validação não registrado: "${tipo}"`);
        return this.montarPrompt(d, entradas, this.relogio()).length <= (await this.tetoDoModelo(this.modeloDaChamada(opcoes))).chars;
    }

    async validar<T = VereditoPadrao>(tipo: string, entradas: Record<string, string | undefined>, opcoes: OpcoesDaChamada = {}): Promise<ResultadoDaValidacao<T>> {
        const d = this.registro.obter(tipo) as DescritorDeValidacao<T> | undefined;
        if (!d) throw new Error(`Tipo de validação não registrado: "${tipo}"`);
        const t0 = Date.now();
        const avaliacaoId = novaAvaliacaoId();
        const telemetria: CallTelemetry = { attempts: [] };
        const modelo = this.modeloDaChamada(opcoes);
        let prompt = '';
        let saidaBruta: string | undefined;
        const modosTentados: string[] = [];
        let nivelEscolhido: PedidoDeRaciocinio | undefined;
        let orcamentoMs: number | undefined;
        let orcamentoEscalado = false;
        // `recusados`: itens cuja citação falhou; `pedidas`: quantos voltaram ao juiz (0 = o pedido não coube na janela, nada foi chamado);
        // `semRelacao`: a nova citação existe, mas não tem nada em comum com o item.
        let novaCitacao: { recusados: number; pedidas: number; aceitas: number; retiradas: number; semRelacao: number; status: string; versao: string; saida?: string } | undefined;

        const concluir = (veredito: VereditoPadrao, desfecho: string): ResultadoDaValidacao<T> => {
            const v = { ...veredito, avaliacaoId };
            gravarAvaliacao({
                id: avaliacaoId, avaliador: `validacao_${d.tipo}`,
                contexto: { traceId: opcoes.traceId, conversationId: opcoes.conversationId, goalId: opcoes.goalId, stepId: opcoes.stepId, phase: opcoes.phase },
                antes: {
                    modelo: modelo || '(padrão do provedor)', versaoPrompt: versaoDoPrompt(this.montarPrompt(d, {})), promptChars: prompt.length,
                    fatos: {
                        raciocinio: d.raciocinio,
                        nivelEscolhido,
                        modosTentados,
                        orcamentoMs,
                        orcamentoEscaladoPeloTrabalho: orcamentoEscalado,
                        entradas: Object.fromEntries(d.entradas.map(e => [e.nome, entradas[e.nome] === undefined ? 'ausente' : `${String(entradas[e.nome]).length} chars`])),
                    },
                    conteudo: { prompt, entradas },
                },
                telemetria,
                depois: {
                    desfecho, estado: v.estado, duracaoMs: Date.now() - t0,
                    fatos: { itens: v.itens.length, ...(novaCitacao ? { novaCitacao: { ...novaCitacao, saida: undefined } } : {}), confianca: v.confianca, faltouInformado: !!v.faltou, dificuldadeInformada: !!v.dificuldade, naoAvaliavelPorque: v.naoAvaliavelPorque, faltou: v.faltou, dificuldade: v.dificuldade },
                    conteudo: { saidaBruta, ...(novaCitacao?.saida ? { saidaDaNovaCitacao: novaCitacao.saida } : {}), itens: v.itens, motivo: v.motivo, faltou: v.faltou, dificuldade: v.dificuldade, extras: v.extras },
                },
            });
            const semVeredito = v.estado === 'nao_avaliavel' && !!v.naoAvaliavelPorque;
            return { veredito: v, semVeredito, desfecho, saidaBruta, deveBloquear: semVeredito && d.semVeredito === 'bloquear', orcamentoMs, adaptado: (d.adaptador ? d.adaptador(v) : v) as T };
        };
        const naoAvaliavel = (porque: string, desfecho: string) =>
            concluir({ estado: 'nao_avaliavel', itens: [], naoAvaliavelPorque: porque }, desfecho);

        // 1. Entradas obrigatórias.
        const ausentes = d.entradas.filter(e => e.obrigatoria && !entradas[e.nome]?.trim()).map(e => e.nome);
        if (ausentes.length) {
            log.info(`[VALIDACAO] tipo=${d.tipo} entradas obrigatórias ausentes: ${ausentes.join(', ')} — não avaliável, sem chamar o modelo`);
            return naoAvaliavel(`entradas obrigatórias ausentes: ${ausentes.join(', ')}`, 'entrada_ausente');
        }

        // 2–3. Prompt por seções e teto.
        prompt = this.montarPrompt(d, entradas, this.relogio());
        // O teto vem da janela REAL do modelo do juiz (medida pelo provedor); sem medição, o número conservador de sempre.
        // Antes era sempre 60 mil — um juiz de nuvem com janela de 1 milhão de tokens ficava "não avaliável" com 93–119 mil
        // caracteres e a resposta passava sem conferência (Windows, 15/10/2026).
        const teto = await this.tetoDoModelo(modelo);
        if (prompt.length > teto.chars) {
            log.info(`[VALIDACAO] tipo=${d.tipo} prompt de ${prompt.length} chars excede ${teto.chars} (${teto.origem}) — não avaliável`);
            return naoAvaliavel(`prompt de ${prompt.length} chars excede o teto de ${teto.chars} (${teto.origem})`, 'acima_do_teto');
        }

        // 4. O modelo do juiz — chamado do jeito que FUNCIONA para ele (ADR-016): capacidade declarada pelo provedor + perfil
        //    aprendido pelo uso. Cada modo (raciocínio do provedor / desligado) tem um PRAZO REAL, dentro do orçamento do juiz: o
        //    juiz nunca passa do orçamento declarado. Modelo que vem falhando como juiz DESTE TIPO em todos os modos: o motor nem chama.
        //    O orçamento acompanha o TAMANHO do trabalho: prompt grande = mais a conferir = mais tempo (ver auxTimeout).
        const orcamento = this.providerFactory.getBudgetAuxiliar('validacao', prompt.length);
        orcamentoMs = orcamento.timeoutMs;
        orcamentoEscalado = orcamento.escaladoPeloTrabalho === true;
        const chaveDoModelo = modelo || '(padrão do provedor)';
        const funcao: FuncaoComNivel = d.nivelDoPainel ?? 'conferencias';
        nivelEscolhido = await this.providerFactory.raciocinioDaFuncao?.(funcao, modelo || undefined);
        // ADR-062: com nível escolhido, o que se aprende vale para o modelo NESSE nível. Na mesma chave, as falhas de um nível baixo nas
        // demais conferências mudariam a ordem da conferência contra a evidência, que ninguém alterou.
        const chaveDoPerfil = nivelEscolhido ? PerfilDoJuiz.chaveComNivel(chaveDoModelo, nivelEscolhido) : chaveDoModelo;
        const disjuntor = this.perfil.estadoDoDisjuntor(chaveDoPerfil, d.tipo);
        if (disjuntor.aberto) {
            const seg = Math.ceil(disjuntor.reabreEmMs / 1000);
            log.warn(`[VALIDACAO] tipo=${d.tipo} modelo=${chaveDoModelo} vem falhando como juiz deste tipo em todos os modos — não chamado por mais ${seg} s (disjuntor do tipo)`);
            return naoAvaliavel(`o modelo vem falhando como juiz deste tipo (${d.tipo}) em todos os modos (nova sondagem em ${seg} s)`, 'juiz_indisponivel');
        }
        let modos = await this.perfil.modosParaTentar(chaveDoModelo, d.raciocinio);
        // ADR-062: o nível escolhido no painel é sempre o primeiro, seja qual for o histórico: três falhas seguidas invertiam a ordem
        // aprendida e a escolha deixava de valer. O outro modo continua só para quando o primeiro não dá veredito.
        if (nivelEscolhido) modos = nivelEscolhido === 'desligado' ? ['desligado', 'livre'] : ['livre', 'desligado'];
        const modoDoNivel = nivelEscolhido ? modos[0] : undefined;
        // `livre` e `desligado` são as chaves do perfil; isto é o que cada um pede de fato ao modelo, e o que vai para o registro.
        const pedidoDoDesligado = (modos.includes('desligado') && nivelEscolhido !== 'desligado' && await this.providerFactory.pedidoSemRaciocinio?.(modelo || undefined, undefined, nivelEscolhido)) || 'desligado';
        const pedidoDoModo = (m: ModoDeRaciocinio): PedidoDeRaciocinio => (m === modoDoNivel && nivelEscolhido) || (m === 'livre' ? 'livre' : pedidoDoDesligado);
        // ADR-024 (etapa 3): o que ESTE trabalho custa a ESTE modelo em cada modo — tokens aprendidos pelo uso e a velocidade
        // MEDIDA dele. Só ESTENDE o prazo (nunca corta antes do que cortava): um modelo lento (local, ~38 tokens/s) ganha o
        // tempo que o trabalho dele precisa; um rápido segue como antes. Sem histórico (< amostra mínima): prazo de sempre.
        const pelaMedicao = new Map<ModoDeRaciocinio, { modelo: string; tokens: number; prazoMs: number; amostras: number; geracao: number }>();
        if (typeof this.providerFactory.orcamentoPeloTrabalho === 'function') {
            for (const m of modos) {
                const o = this.providerFactory.orcamentoPeloTrabalho(modelo || undefined, pedidoDoModo(m), `ValidationEngine:${d.tipo}`, prompt.length);
                if (o) pelaMedicao.set(m, o);
            }
        }
        // ADR-024 (etapa 4): entre modos que JÁ provaram dar veredito para este modelo, o mais BARATO em tokens neste tipo de
        // trabalho. Medido em 16/10: sem raciocínio, um modelo local deu veredito com ~10× menos tokens. Mas trocar o modo pode
        // mudar a QUALIDADE (5 casos comparados é pouco) — por isso, por padrão, só registra (sombra); troca de verdade só com
        // JUIZ_MODO_PELO_CUSTO=1.
        if (!nivelEscolhido && modos.length > 1 && modos.every(m => pelaMedicao.has(m) && this.perfil.confiavel(chaveDoPerfil, m))) {
            const pelosTokens = modos.toSorted((a, b) => pelaMedicao.get(a)!.tokens - pelaMedicao.get(b)!.tokens);
            if (pelosTokens[0] !== modos[0]) {
                const ativo = process.env.JUIZ_MODO_PELO_CUSTO === '1';
                log.info(`[JUIZ-MODO-${ativo ? 'CUSTO' : 'SOMBRA'}] tipo=${d.tipo} modelo=${chaveDoModelo} hoje=${modos[0]} pelo_custo=${pelosTokens[0]} (${pelosTokens.map(m => `${m}=${pelaMedicao.get(m)!.tokens} tokens`).join(', ')})${ativo ? ' — usando o mais barato' : ' — só registrado (JUIZ_MODO_PELO_CUSTO desligado)'}`);
                if (ativo) modos = pelosTokens;
            }
        }
        // ADR-027: sem teto do objetivo — o objetivo não tem mais relógio.
        const somaMedida = [...pelaMedicao.values()].reduce((n, o) => n + o.prazoMs, 0);
        const prazoTotal = Math.max(orcamento.timeoutMs, somaMedida);
        if (prazoTotal > orcamento.timeoutMs) {
            orcamentoMs = prazoTotal;
            log.info(`[VALIDACAO] tipo=${d.tipo} prazo pelo trabalho medido: ${[...pelaMedicao].map(([m, o]) => `${pedidoDoModo(m)}=${o.tokens} tokens a ${o.geracao.toFixed(1)} tok/s (n=${o.amostras}) → ${Math.round(o.prazoMs / 1000)} s`).join('; ')} — prazo ${Math.round(orcamento.timeoutMs / 1000)} s → ${Math.round(prazoTotal / 1000)} s`);
        }
        const limite = t0 + prazoTotal;
        // Uma chamada ao juiz, com o corte só por silêncio — a mesma para o veredito e para o pedido de nova citação.
        const chamar = async (mensagens: LLMMessage[], modo: ModoDeRaciocinio, fatia: number, fase: string, orcamentoEmTokens?: number) => {
            const ctrl = new AbortController();
            // ADR-024/027: o prazo da vez (fatia) NÃO corta um modelo que AINDA ESTÁ GERANDO — reteste do GenOffice (16/10/2026):
            // juiz cortado aos 59 s com 2,3 mil tokens porque a nuvem estava lenta (~40 tok/s, contra 238 medidos). No prazo, olha
            // a telemetria AO VIVO: chegou pedaço dentro da janela de silêncio (silencioDoModeloMs) → confere de novo a cada 2 s, sem teto de duração
            // (ADR-027: o orçamento em tokens e o teto do objetivo deixaram de cortar). Em silêncio na fatia, é travamento:
            // corta. Sem telemetria ao vivo (provedor sem streaming), não há sinal de progresso: corta no prazo como antes, e
            // o teto abaixo é o do provedor sem streaming.
            // ADR-027, revisão 2 (18/12/2026): o orçamento medido em tokens também NÃO vai mais ao provedor como teto de saída
            // (`num_predict`/`max_tokens`). Caso real (VPS, objetivo da Selic): o juiz final gastou os 22.511 tokens do teto
            // raciocinando, duas vezes, sem escrever o veredito; sem veredito o objetivo replanejou e refez o trabalho. O
            // orçamento continua dando o prazo da fatia; o limite de tamanho que sobra é a janela de contexto do modelo.
            const tetoDaChamada = Math.max(fatia, tetoDoPerfilAuxiliar('validacao'));
            const tentativasAntes = telemetria.attempts.length;
            let continuouGerando = false;
            let timer: NodeJS.Timeout;
            const decidirNoPrazo = (): void => {
                const t = telemetria.attempts.length > tentativasAntes ? telemetria.attempts[telemetria.attempts.length - 1] : undefined;
                const gerando = !!t?.ultimoPedacoEm && Date.now() - t.ultimoPedacoEm < silencioDoModeloMs();
                if (gerando) {
                    if (!continuouGerando) {
                        continuouGerando = true;
                        log.info(`[VALIDACAO] tipo=${fase} modelo=${chaveDoModelo} modo=${pedidoDoModo(modo)} prazo da vez (${Math.round(fatia / 1000)} s) chegou com o modelo AINDA GERANDO (${t?.pedacosAteAgora ?? 0} pedaços${orcamentoEmTokens ? `; orçamento ${orcamentoEmTokens}` : ''}) — não corta; só o silêncio corta`);
                    }
                    timer = setTimeout(decidirNoPrazo, 2000);
                    return;
                }
                ctrl.abort();
            };
            timer = setTimeout(decidirNoPrazo, fatia);
            try {
                return await this.providerFactory.chatWithFallback(
                    mensagens, undefined, undefined, tetoDaChamada, combinarSinais(opcoes.signal, ctrl.signal), modelo || undefined,
                    { reasoningIntensive: modo === 'livre' || pedidoDoDesligado === 'livre', raciocinio: modo === 'livre' ? 'livre' : pedidoDoDesligado, funcao: modo === modoDoNivel ? funcao : undefined, saidaJson: true, prazoDaVezMs: fatia, diag: { component: 'ValidationEngine', role: 'validator', phase: fase, goalId: opcoes.goalId }, telemetry: telemetria },
                );
            } finally {
                clearTimeout(timer!);
            }
        };
        let modoDoVeredito: ModoDeRaciocinio = d.raciocinio;
        let lido: ReturnType<typeof lerSaidaDoModelo> = null;
        // ADR-027: o laço não desiste mais por tempo — este valor só vale se não houver modo nenhum para tentar.
        let falha: { porque: string; desfecho: string } = { porque: 'nenhum modo de chamada para tentar', desfecho: 'juiz_indisponivel' };
        for (let i = 0; i < modos.length; i++) {
            // ADR-027: o modo seguinte é tentado sempre que o anterior não deu veredito — o anterior pode ter trabalhado além
            // do orçamento (gerando, não é cortado). A fatia dele parte do orçamento, não do que "sobrou" no relógio.
            const restante = Math.max(limite - Date.now(), orcamento.timeoutMs);
            const ultimo = i === modos.length - 1;
            const confiavel = i === 0 && this.perfil.confiavel(chaveDoPerfil, modos[0]);
            const medidoDoModo = pelaMedicao.get(modos[i]);
            let fatia = ultimo
                ? restante
                : (confiavel
                    ? (orcamento.timeoutMs >= 15000 ? Math.max(1, Math.round(restante * 0.75)) : restante)
                    : Math.max(1, Math.round(restante * FATIA_DO_PRIMEIRO_MODO)));
            // O modo com custo medido recebe pelo menos o que o trabalho dele precisa (dentro do que resta).
            if (medidoDoModo && !ultimo) fatia = Math.max(fatia, Math.min(restante, medidoDoModo.prazoMs));
            const t1 = Date.now();
            modosTentados.push(pedidoDoModo(modos[i]));
            let resultado;
            try {
                resultado = await chamar([{ role: 'user', content: prompt }], modos[i], fatia, d.tipo, medidoDoModo?.tokens);
            } catch (err) {
                // Falha de infraestrutura (rede, provedor): não diz nada sobre o modo — não pune o perfil nem tenta o outro.
                return naoAvaliavel(`erro na chamada: ${String(err).slice(0, 120)}`, 'erro');
            }
            const ms = Date.now() - t1;
            if (opcoes.signal?.aborted || sinalDoTurno()?.aborted) return naoAvaliavel('cancelado pelo usuário', 'llm_cancelled');
            if (resultado.status === 'success') {
                saidaBruta = resultado.content;
                const diagnosticoLeitura: { motivo?: string } = {};
                lido = lerSaidaDoModelo(saidaBruta || '', (d.camposExtras ?? []).map(c => c.nome), diagnosticoLeitura, { exigeItens: d.agregacao === 'itens' });
                this.perfil.registrar(chaveDoPerfil, modos[i], !!lido, ms, d.tipo);
                log.info(`[VALIDACAO] tipo=${d.tipo} modelo=${chaveDoModelo} modo=${pedidoDoModo(modos[i])} ${lido ? 'veredito' : 'saída sem estrutura'} em ${ms} ms${lido || ultimo ? '' : ' — tentando o outro modo'}`);
                if (lido) { modoDoVeredito = modos[i]; break; }
                falha = { porque: diagnosticoLeitura.motivo ?? 'saída do modelo sem a estrutura do contrato', desfecho: 'saida_invalida' };
                continue;
            }
            if (resultado.status === 'timeout' || resultado.status === 'cancelled') {
                // O modelo não concluiu NA FATIA deste modo (nem sinal do usuário): este modo é lento demais para este modelo.
                this.perfil.registrar(chaveDoPerfil, modos[i], false, ms, d.tipo);
                // O que o modelo escreveu até ser cortado é a pista de por que não concluiu (com o raciocínio desligado, há modelos que
                // escrevem a análise inteira no conteúdo antes do JSON) — o fim dele vai para o log, nunca para o veredito.
                const escritoAteOCorte = (resultado.content ?? '').trim();
                log.info(`[VALIDACAO] tipo=${d.tipo} modelo=${chaveDoModelo} modo=${pedidoDoModo(modos[i])} sem veredito em ${ms} ms (fatia ${fatia} ms)${ultimo ? '' : ' — tentando o outro modo'}` +
                    (escritoAteOCorte ? ` — escreveu ${escritoAteOCorte.length} chars até o corte; fim: "${escritoAteOCorte.slice(-400).replace(/\s+/g, ' ')}"` : ''));
                falha = { porque: `modelo não concluiu (${resultado.status === 'cancelled' ? 'timeout' : resultado.status})`, desfecho: 'llm_timeout' };
                continue;
            }
            // 'error', 'empty'…: o provedor falhou — não é comportamento do modelo; não pune o perfil nem tenta outro modo.
            return naoAvaliavel(`modelo não concluiu (${resultado.status})`, `llm_${resultado.status}`);
        }

        // 5. Leitura estrutural e pré-verificações.
        if (!lido) return naoAvaliavel(falha.porque, falha.desfecho);
        if (d.preVerificacoes?.includes('citacao_existe_na_fonte')) {
            const papeisDaCitacao = d.fontesDaCitacao ?? ['fonte_de_verdade'];
            const fontes = d.entradas.filter(e => papeisDaCitacao.includes(e.papel)).map(e => entradas[e.nome] ?? '');
            // O juiz lê as fontes com os segredos trocados por um marcador (o provedor mascara toda chamada, ADR-019): a linha que ele
            // copia traz o marcador, que não existe no texto original.
            const vistas = fontes.map(f => mascararSegredos(f));
            fontes.push(...vistas.filter((f, i) => f !== fontes[i]));
            const citados = lido.itens.filter(it => exigeCitacao(d, it.confere));
            for (const it of citados) it.citacaoConfere = citacaoExiste(it.trecho ?? '', fontes);
            // Citação que ninguém exigiu não decide nada, mas é conferida: quem a mostra ("na fonte: …") precisa saber se ela existe.
            for (const it of lido.itens) if (it.trecho && !citados.includes(it)) it.citacaoConfere = citacaoExiste(it.trecho, fontes);
            const recusados = lido.itens.map((it, i) => ({ n: i + 1, it })).filter(({ it }) => citados.includes(it) && !it.citacaoConfere);
            if (recusados.length) {
                // A cópia errada é um erro de FORMA do juiz: quem a conserta é ele, com a conversa inteira à vista. Descartar o item
                // aqui transformava resposta certa em "não avaliável" (aviso indevido, etapa refeita, replanejamento).
                const mensagens: LLMMessage[] = [
                    { role: 'user', content: prompt }, { role: 'assistant', content: saidaBruta ?? '' },
                    { role: 'user', content: pedidoDeNovaCitacao(recusados, fontes) },
                ];
                const tamanho = mensagens.reduce((n, m) => n + m.content.length, 0);
                const registro = novaCitacao = { recusados: recusados.length, pedidas: 0, aceitas: 0, retiradas: 0, semRelacao: 0, status: 'acima_do_teto', versao: VERSAO_DO_SEGUNDO_PEDIDO, saida: undefined as string | undefined };
                if (tamanho <= teto.chars) {
                    registro.pedidas = recusados.length;
                    try {
                        const r = await chamar(mensagens, modoDoVeredito, Math.max(orcamento.timeoutMs, pelaMedicao.get(modoDoVeredito)?.prazoMs ?? 0), `${d.tipo}_nova_citacao`);
                        // `cancelled` sem o sinal do usuário é o corte por silêncio do próprio motor, como no laço do veredito.
                        const doUsuario = opcoes.signal?.aborted || sinalDoTurno()?.aborted;
                        registro.status = r.status === 'cancelled' && !doUsuario ? 'timeout' : r.status;
                        if (r.status === 'success') registro.saida = r.content;
                    } catch (err) {
                        // O veredito já existe: a falha daqui só deixa os itens como estavam, e fica registrada.
                        registro.status = `erro: ${String(err).slice(0, 120)}`;
                    }
                    if (opcoes.signal?.aborted || sinalDoTurno()?.aborted) return naoAvaliavel('cancelado pelo usuário', 'llm_cancelled');
                }
                const refeitas = lerCitacoesRefeitas(registro.saida ?? '');
                for (const { n, it } of recusados) {
                    const respostas = refeitas.get(n) ?? [];
                    if (respostas.some(r => r.confere === 'nao')) it.confereDoModelo = 'nao';
                    // O item só se mantém com a confirmação dele E a citação conferida. Outro veredito no lugar é desistência, nunca troca.
                    if (respostas.some(r => !r.sustenta || (r.confere && r.confere !== it.confere))) { registro.retiradas++; continue; }
                    const existentes = respostas.filter(r => r.trecho && citacaoExiste(r.trecho, fontes));
                    const nova = existentes.find(r => citacaoDoMesmoAssunto(r.trecho!, it));
                    if (nova) { it.trecho = nova.trecho; it.citacaoConfere = true; registro.aceitas++; } else if (existentes.length) registro.semRelacao++;
                }
                log.info(`[VALIDACAO] tipo=${d.tipo} modelo=${chaveDoModelo} ${recusados.length} citação(ões) fora da fonte — ` +
                    (registro.pedidas ? `nova citação pedida ao juiz: ${registro.aceitas} aceita(s), ${registro.retiradas} retirada(s), ${registro.semRelacao} sem relação com o item (${registro.status})` : 'nova citação NÃO pedida: a conversa não cabe na janela do juiz'));
            }
            for (const { it } of recusados) {
                // Citação que não está na fonte não decide nada — mas o que o modelo disse fica registrado no item (A1-r). O "nao" da releitura já está lá.
                if (!it.citacaoConfere && it.confere !== 'sem_evidencia') { it.confereDoModelo ??= it.confere; it.confere = 'sem_evidencia'; }
            }
        }
        const estado = d.agregacao === 'itens' ? agregarPorItens(lido.itens) : (lido.estadoDoModelo ?? 'nao_avaliavel');
        const { estadoDoModelo: _ignorado, ...resto } = lido;
        return concluir({ ...resto, estado, naoAvaliavelPorque: estado === 'nao_avaliavel' && d.agregacao === 'modelo' && !lido.estadoDoModelo ? 'o modelo não declarou o estado' : undefined }, 'veredito');
    }
}
