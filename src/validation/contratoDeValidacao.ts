/**
 * Contrato de validação (ADR-014, Sprint M0.1).
 *
 * Um único motor (`ValidationEngine`) executa todas as validações por LLM; cada TIPO de validação é um descritor —
 * dados, não código: a pergunta, as entradas com o papel de cada uma, o checklist, o modo de raciocínio, o modelo e o
 * adaptador para o formato que o consumidor já usa. É o princípio do MCP (contrato declarativo que o cliente descobre)
 * aplicado às decisões internas: uma correção feita no motor vale para todos os tipos, e é impossível chamar uma
 * validação sem as entradas que ela declarou (princípio "Informação Completa para Decidir").
 *
 * Este módulo é folha: só tipos, o registro de descritores e a leitura estrutural da saída do modelo. Não chama LLM.
 */
import { PALAVRAS_VAZIAS, normalizarParaBusca } from '../shared/palavrasDoTexto';

/** Papel de uma entrada no julgamento — define a seção do prompt e se pode ser cortada. */
export type PapelDaEntrada =
    /** O que está sendo julgado. Nunca cortado. */
    | 'objeto'
    /** Contra o que se julga (saídas de ferramenta, arquivo gerado). Nunca cortado. */
    | 'fonte_de_verdade'
    /** O pedido do usuário. Nunca cortado; nunca é evidência. */
    | 'contexto_do_usuario'
    /** O que já foi tentado, o que falhou, o que foi entregue. Pode ter corte declarado. */
    | 'contexto_da_execucao';

export interface EntradaDeclarada {
    nome: string;
    /** Rótulo legível da seção no prompt (ex.: "Resposta ao usuário", "Plano"). */
    rotulo: string;
    papel: PapelDaEntrada;
    obrigatoria: boolean;
    /** Só para `contexto_da_execucao`: trecho máximo, sempre declarado no prompt. */
    corteMaxChars?: number;
}

/** Quanto o modelo raciocina antes de responder. `livre` = o padrão do modelo (comportamento de hoje). */
export type ModoDeRaciocinio = 'desligado' | 'livre';

/** Verificações determinísticas que o motor sabe executar sobre a saída do modelo, declaradas pelo nome. */
export type PreVerificacao =
    /** O item marcado precisa citar um trecho que existe literalmente na fonte. Quais vereditos exigem: `citacaoExigidaEm`. */
    | 'citacao_existe_na_fonte';

export interface ItemJulgado {
    item: string;
    confere: 'sim' | 'nao' | 'sem_evidencia';
    evidencia?: string;
    /** A citação. O modelo devolve um trecho ou uma lista deles; a lista chega aqui unida por " … " (`lerTrecho`). */
    trecho?: string;
    /** Preenchido pela pré-verificação `citacao_existe_na_fonte`. */
    citacaoConfere?: boolean;
    /**
     * O que o MODELO disse do item, quando a pré-verificação de citação o rebaixou para `sem_evidencia`. É fato do veredito, não
     * reinterpretação: "o juiz apontou contradição, mas a citação não conferiu" não é o mesmo que "a evidência não determina"
     * (A1-r, decisão da operadora em 05/11/2026 — 2 contradições reais perdidas assim em produção, 30/10 e 04/11).
     * Na segunda chance, um "nao" dito em qualquer das duas leituras fica aqui, mesmo que o juiz tenha voltado atrás: ele ainda impede
     * liberar a resposta só com aviso (na dúvida, o lado seguro).
     */
    confereDoModelo?: 'sim' | 'nao';
}

export type EstadoDoVeredito = 'aprovado' | 'reprovado' | 'nao_avaliavel';

export interface VereditoPadrao {
    estado: EstadoDoVeredito;
    itens: ItemJulgado[];
    confianca?: number;
    motivo?: string;
    /** Observação opcional do modelo: a informação que faltou para decidir. Só observabilidade; ausente quando ele a deixou vazia. */
    faltou?: string;
    /** Observação opcional do modelo: outro problema que dificultou a decisão. Só observabilidade; ausente quando ele a deixou vazia. */
    dificuldade?: string;
    /** Por que o motor não chegou a um veredito do modelo (entrada ausente, orçamento, falha). */
    naoAvaliavelPorque?: string;
    avaliacaoId?: string;
    /** Campos extras declarados pelo descritor (`camposExtras`), lidos da saída do modelo. ADR-015. */
    extras?: Record<string, string>;
}

export interface DescritorDeValidacao<TAdaptado = VereditoPadrao> {
    /** Identificador estável do tipo (ex.: 'saida_contra_evidencia'). Vira `validacao_<tipo>` no gravador de voo. */
    tipo: string;
    /** O que exatamente está sendo decidido. */
    pergunta: string;
    entradas: EntradaDeclarada[];
    /** Perguntas que o modelo responde, uma a uma. */
    checklist: string[];
    /**
     * Como o estado sai: `modelo` = o modelo diz aprovado/reprovado; `itens` = derivado dos itens
     * (algum `nao` → reprovado; algum `sem_evidencia` → nao_avaliavel; todos `sim` → aprovado; nenhum → aprovado).
     */
    agregacao: 'modelo' | 'itens';
    preVerificacoes?: PreVerificacao[];
    /**
     * ADR-015: de quais papéis o trecho de `citacao_existe_na_fonte` pode vir. Padrão: só `fonte_de_verdade`. Um tipo
     * em que o próprio objeto é fonte legítima (o pedido do usuário pode conter o dado) declara também `objeto`.
     */
    fontesDaCitacao?: PapelDaEntrada[];
    /**
     * Quais vereditos do item precisam de citação. Padrão: `sim` e `nao`. Um tipo em que `nao` quer dizer "não está escrito em
     * lugar nenhum" declara só `sim`: ausência não tem trecho para copiar, e cobrar um rebaixava o item sempre.
     */
    citacaoExigidaEm?: ReadonlyArray<'sim' | 'nao'>;
    /**
     * ADR-015: campos de texto a mais na saída do modelo (ex.: a pergunta a fazer ao usuário). O motor os pede no
     * formato JSON com a instrução declarada e os devolve em `VereditoPadrao.extras`. Genérico — o motor não sabe o
     * que cada um significa.
     */
    camposExtras?: Array<{ nome: string; instrucao: string }>;
    raciocinio: ModoDeRaciocinio;
    /** ADR-062: qual dos dois níveis do juiz no painel vale para este tipo. Ausente = o das demais conferências. */
    nivelDoPainel?: 'evidencia' | 'conferencias';
    /**
     * Política declarada para quando o motor NÃO chega a um veredito (modelo fora, prazo, saída inválida, prompt acima do
     * teto) — vale para todo consumidor do tipo, em vez de cada um decidir do seu jeito. `bloquear`: sem veredito não se
     * confia (a coisa julgada não passa); `liberar`: a falta do juiz não derruba o fluxo (fica no log e no gravador).
     * O modelo é UM só para todos os tipos (`OBSERVER_MODEL`, a chave do juiz): não há modelo por tipo.
     */
    semVeredito: 'bloquear' | 'liberar';
    /** Traduz o veredito padrão para o formato que o consumidor de hoje já usa. */
    adaptador?: (v: VereditoPadrao) => TAdaptado;
}

// ── Registro de tipos ────────────────────────────────────────────────────────────────────────────

const PAPEIS_SEM_CORTE: ReadonlySet<PapelDaEntrada> = new Set(['objeto', 'fonte_de_verdade', 'contexto_do_usuario']);

/** Valida um descritor na hora do registro — erro de contrato aparece no boot/teste, não no meio de um julgamento. */
export function validarDescritor(d: DescritorDeValidacao<unknown>): string[] {
    const erros: string[] = [];
    if (!/^[a-z][a-z0-9_]*$/.test(d.tipo)) erros.push(`tipo "${d.tipo}" deve ser snake_case`);
    if (!d.pergunta.trim()) erros.push('pergunta vazia');
    if (!d.entradas.some(e => e.papel === 'objeto')) erros.push('nenhuma entrada com papel "objeto"');
    const nomes = new Set<string>();
    for (const e of d.entradas) {
        if (nomes.has(e.nome)) erros.push(`entrada "${e.nome}" repetida`);
        nomes.add(e.nome);
        if (e.corteMaxChars !== undefined && PAPEIS_SEM_CORTE.has(e.papel)) {
            erros.push(`entrada "${e.nome}" (papel ${e.papel}) não pode ter corte — só contexto_da_execucao`);
        }
    }
    if (d.checklist.length === 0) erros.push('checklist vazio');
    if (d.semVeredito !== 'bloquear' && d.semVeredito !== 'liberar') erros.push('semVeredito deve ser "bloquear" ou "liberar"');
    const papeisDaCitacao = d.fontesDaCitacao ?? ['fonte_de_verdade'];
    if (d.preVerificacoes?.includes('citacao_existe_na_fonte') && !d.entradas.some(e => papeisDaCitacao.includes(e.papel))) {
        erros.push('citacao_existe_na_fonte exige ao menos uma entrada com papel de fonte da citação');
    }
    const reservados = new Set(['estado', 'itens', 'confianca', 'motivo', 'faltou', 'dificuldade']);
    for (const c of d.camposExtras ?? []) {
        if (!/^[a-z][a-z0-9_]*$/.test(c.nome)) erros.push(`campo extra "${c.nome}" deve ser snake_case`);
        if (reservados.has(c.nome)) erros.push(`campo extra "${c.nome}" colide com um campo do veredito padrão`);
        if (!c.instrucao.trim()) erros.push(`campo extra "${c.nome}" sem instrução`);
    }
    return erros;
}

export class RegistroDeValidacoes {
    private readonly porTipo = new Map<string, DescritorDeValidacao<unknown>>();

    registrar(d: DescritorDeValidacao<unknown>): void {
        const erros = validarDescritor(d);
        if (erros.length) throw new Error(`Descritor de validação "${d.tipo}" inválido: ${erros.join('; ')}`);
        if (this.porTipo.has(d.tipo)) throw new Error(`Tipo de validação "${d.tipo}" já registrado`);
        this.porTipo.set(d.tipo, d);
    }

    obter(tipo: string): DescritorDeValidacao<unknown> | undefined {
        return this.porTipo.get(tipo);
    }

    /** Lista para o painel e para o recenseamento (S356). */
    tipos(): readonly DescritorDeValidacao<unknown>[] {
        return [...this.porTipo.values()];
    }
}

// ── Leitura estrutural da saída do modelo ────────────────────────────────────────────────────────

/** O item precisa de citação conferida neste tipo? */
export function exigeCitacao(d: Pick<DescritorDeValidacao<unknown>, 'citacaoExigidaEm'>, confere: ItemJulgado['confere']): boolean {
    return confere !== 'sem_evidencia' && (d.citacaoExigidaEm ?? ['sim', 'nao']).includes(confere);
}

/**
 * A citação como o modelo a devolveu: um trecho, ou uma lista quando a afirmação se apoia em pedaços separados da fonte ("caiu
 * de 120 para 90" precisa de dois). A lista vira o texto com " … " que a conferência já sabe separar.
 */
function lerTrecho(v: unknown): string | undefined {
    if (typeof v === 'string') return v;
    if (!Array.isArray(v)) return undefined;
    // Número solto (`["erros=0", 75]`) também é citação: descartá-lo deixava um valor inventado passar sem conferência.
    // Pela mesma razão, um elemento que não é texto nem número (`{"v":75}`, `["75"]`) invalida a citação inteira.
    const lidas = v.map(x => (typeof x === 'number' ? String(x) : x ?? ''));
    if (!lidas.every((x): x is string => typeof x === 'string')) return undefined;
    const partes = lidas.filter(x => x.trim() !== '');
    return partes.length ? partes.join(' … ') : undefined;
}

/** O que o juiz respondeu, para um item, ao pedido de nova citação. */
export interface CitacaoRefeita {
    trecho?: string;
    /** Só `true` quando ele disse que sim. Campo ausente, "nao", 0 ou qualquer outra forma não é confirmação. */
    sustenta: boolean;
    /** Veredito mandado junto, que ninguém pediu: diferente do original, é o juiz voltando atrás. */
    confere?: string;
}

const textoDoCampo = (v: unknown): string => normalizarParaBusca(String(v).trim());

/**
 * Lê a resposta ao pedido de nova citação: `{"itens":[{"n":1,"trecho":["…"],"sustenta":true}]}`. Devolve TODAS as respostas dadas a
 * cada item: respondido duas vezes, uma desistência vale mais que uma confirmação, e quem sabe o que é desistência é o motor.
 */
export function lerCitacoesRefeitas(saida: string): Map<number, CitacaoRefeita[]> {
    const refeitas = new Map<number, CitacaoRefeita[]>();
    const itens = extrairObjetoDoVeredito(saida)?.itens;
    for (const x of Array.isArray(itens) ? itens : []) {
        const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        const n = typeof o.n === 'string' && /^\d+$/.test(o.n.trim()) ? Number(o.n) : o.n;
        if (typeof n !== 'number' || !Number.isInteger(n)) continue;
        refeitas.set(n, [...(refeitas.get(n) ?? []), {
            trecho: lerTrecho(o.trecho),
            // "sim" é o vocabulário do próprio contrato: contá-lo como desistência derrubava item certo.
            sustenta: o.sustenta === true || ['true', 'sim'].includes(textoDoCampo(o.sustenta)),
            confere: o.confere === undefined || o.confere === null ? undefined : textoDoCampo(o.confere),
        }]);
    }
    return refeitas;
}

/** Palavras que aparecem em qualquer frase, além das da busca: "para" ou "mais" em comum não fazem dois textos falarem da mesma coisa. */
const PALAVRAS_SEM_ASSUNTO: ReadonlySet<string> = new Set([...PALAVRAS_VAZIAS, 'este', 'esta', 'isto', 'esses', 'essas', 'aquele', 'aquela', 'ele', 'ela', 'eles', 'elas',
    'sera', 'serao', 'seria', 'sendo', 'sido', 'estava', 'estavam', 'havia', 'houve', 'vai', 'vao', 'deve', 'devem', 'podem', 'tinha', 'nada',
    'seu', 'sua', 'seus', 'suas', 'meu', 'minha', 'voce', 'sem', 'sob', 'sobre', 'entre', 'ate', 'desde', 'pelo', 'pela', 'pelos', 'pelas', 'num', 'numa', 'aos', 'mais', 'menos',
    'muito', 'muita', 'muitos', 'muitas', 'todo', 'toda', 'todos', 'todas', 'cada', 'outro', 'outra', 'outros', 'outras', 'quando', 'onde', 'qual', 'quais', 'quem', 'porque', 'entao', 'tambem', 'ainda',
    'apenas', 'nem', 'sim', 'aqui', 'ali', 'foi', 'foram', 'ser', 'sao', 'era', 'estao', 'tem', 'ter', 'esta', 'estar', 'ha',
    'this', 'that', 'these', 'those', 'from', 'was', 'were', 'are', 'has', 'have', 'had', 'been', 'being', 'will', 'would', 'can', 'could', 'should', 'must', 'may', 'does', 'did', 'not', 'yes', 'you', 'your', 'its', 'all', 'any', 'when', 'where', 'which', 'who', 'into', 'than', 'then', 'there',
    'los', 'las', 'una', 'del', 'por', 'con', 'sin', 'pero', 'donde', 'como', 'este', 'esto', 'son', 'fue', 'fueron', 'sera', 'puede', 'debe', 'hay', 'mas', 'muy']);

/** As palavras de um texto, comparáveis. `forte`: basta uma em comum — palavra de 3 letras ou mais, sigla ("CPU", "TV") ou medida ("15h", "90"). */
function palavras(texto: string): Array<{ chave: string; forte: boolean }> {
    return (texto.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []).flatMap(crua => {
        const chave = normalizarParaBusca(crua);
        // "E1" é o número que o sistema deu à evidência: está em toda fonte e em todo item, então não aproxima nada.
        if (PALAVRAS_SEM_ASSUNTO.has(chave) || /^E\d+$/.test(crua)) return [];
        const forte = chave.length >= 3 || (chave.length === 2 && (/\d/.test(chave) || /^\p{Lu}+$/u.test(crua)));
        // "90ms" e "90 ms" são a mesma medida.
        return [{ chave, forte }, ...(chave.match(/\d{2,}/g) ?? []).map(numero => ({ chave: numero, forte: true }))];
    });
}

/**
 * A nova citação é o CONSERTO da que falhou, então tem de ter alguma palavra em comum com ela, com o item ou com o valor que ele traz.
 * Não diz se a citação prova o item (isso é do juiz); recusa a linha qualquer que ele copia para cumprir a tarefa. Citação só de
 * palavras fracas ("x = 5") é comparada por elas. Sem nada em comum, o item
 * fica como ficava antes da segunda chance: sem evidência. Medições na ADR-014 (25/12/2026).
 */
export function citacaoDoMesmoAssunto(nova: string, item: Pick<ItemJulgado, 'item' | 'trecho' | 'evidencia'>): boolean {
    const doItem = new Set(palavras([item.item, item.trecho, item.evidencia].filter(Boolean).join(' ')).map(p => p.chave));
    const daNova = palavras(nova);
    const fortes = daNova.filter(p => p.forte);
    return (fortes.length ? fortes : daNova).some(p => doItem.has(p.chave));
}

const CONFERE: ReadonlySet<string> = new Set(['sim', 'nao', 'sem_evidencia']);
const ESTADOS: ReadonlySet<string> = new Set(['aprovado', 'reprovado']);

/**
 * Acha o objeto JSON do veredito no texto do modelo. Modelos que escrevem uma análise antes da resposta (mesmo com o
 * raciocínio desligado) deixam chaves soltas e exemplos de JSON no meio da prosa — "do primeiro { ao último }" quebrava e o
 * juiz ficava sem veredito (achado ao vivo, 09/10/2026: 6 de 12 casos). Varre os objetos de nível superior, com contagem de
 * chaves que respeita strings, e fica com o ÚLTIMO que é um objeto de veredito (tem `estado` ou `itens`). Estrutural: só
 * forma — o texto do modelo não é interpretado.
 * O texto é varrido como veio: cercas de código em volta do objeto não atrapalham a varredura, e apagá-las antes apagava
 * também as que estão DENTRO das strings (rodada com o Qwen4, 18/12/2026: a `resposta_ao_usuario` do juiz de conclusão
 * chegava ao usuário sem as cercas de "Ran 17 tests…" e de um bloco `bat`).
 */
export function extrairObjetoDoVeredito(texto: string): Record<string, unknown> | null {
    let achado: Record<string, unknown> | null = null;
    let i = 0;
    while (i < texto.length) {
        const inicio = texto.indexOf('{', i);
        if (inicio < 0) break;
        let profundidade = 0, emTexto = false, escape = false, j = inicio;
        for (; j < texto.length; j++) {
            const ch = texto[j];
            if (escape) { escape = false; continue; }
            if (emTexto) { if (ch === '\\') escape = true; else if (ch === '"') emTexto = false; continue; }
            if (ch === '"') emTexto = true;
            else if (ch === '{') profundidade++;
            else if (ch === '}') { profundidade--; if (profundidade === 0) break; }
        }
        if (profundidade === 0 && j < texto.length) {
            try {
                const o = JSON.parse(texto.slice(inicio, j + 1)) as unknown;
                if (o && typeof o === 'object' && !Array.isArray(o) && ('estado' in o || 'itens' in o)) achado = o as Record<string, unknown>;
            } catch { /* não é JSON: segue procurando */ }
            i = j + 1;
        } else {
            i = inicio + 1;
        }
    }
    return achado;
}

/**
 * Lê a saída do modelo. Estrutural: valida forma, tipos e valores permitidos do que decide; o texto não é interpretado.
 * Devolve null quando a forma não confere (o motor trata como não avaliável; uma saída malformada nunca é "consertada").
 */
export function lerSaidaDoModelo(
    saida: string,
    nomesExtras: readonly string[] = [],
    diagnostico?: { motivo?: string },
    /**
     * `exigeItens`: o tipo agrega o veredito pelos itens (`agregacao: 'itens'`). Sem a lista, "nenhuma afirmação" e "o modelo
     * não devolveu a lista" ficavam iguais — e lista vazia agrega como aprovado (falha aberta; medição de 05/11/2026: o
     * Bonsai devolveu um veredito sem itens cujo motivo citava três afirmações sem evidência). Aqui a falta é saída inválida.
     *
     * `exigeEstado`: o tipo usa o veredito que o modelo declara. Sem ele não há o que usar: é saída inválida, e o motor pede de novo
     * no outro modo. Modelo local, 27/12/2026: `"state":"reprovado"` no lugar de `"estado"` em 2 de 12 respostas, e o veredito se perdia.
     */
    opcoes: { exigeItens?: boolean; exigeEstado?: boolean } = {},
): Omit<VereditoPadrao, 'estado'> & { estadoDoModelo?: 'aprovado' | 'reprovado' } | null {
    const bruto = extrairObjetoDoVeredito(saida);
    if (!bruto) return null;

    const temItens = Object.prototype.hasOwnProperty.call(bruto, 'itens');
    if (temItens && !Array.isArray(bruto.itens)) {
        diagnostico && (diagnostico.motivo = 'campo "itens" não é uma lista');
        return null;
    }
    if (!temItens && opcoes.exigeItens) {
        diagnostico && (diagnostico.motivo = 'faltou o campo "itens" (use "itens": [] quando não houver o que listar)');
        return null;
    }
    const itensBrutos = Array.isArray(bruto.itens) ? bruto.itens : [];
    const itens: ItemJulgado[] = [];
    for (const x of itensBrutos) {
        if (!x || typeof x !== 'object') return null;
        const o = x as Record<string, unknown>;
        const item = typeof o.item === 'string' ? o.item.trim() : '';
        // "não" é o "nao" do contrato, escrito com acento.
        const confere = typeof o.confere === 'string' ? textoDoCampo(o.confere) : '';
        if (!item || !CONFERE.has(confere)) {
            diagnostico && (diagnostico.motivo = !item ? 'item sem o texto em "item"' : 'item com "confere" fora de sim | nao | sem_evidencia');
            return null;
        }
        itens.push({
            item,
            confere: confere as ItemJulgado['confere'],
            evidencia: typeof o.evidencia === 'string' ? o.evidencia : undefined,
            trecho: lerTrecho(o.trecho),
        });
    }
    const estado = typeof bruto.estado === 'string' ? bruto.estado.trim().toLowerCase() : '';
    if (opcoes.exigeEstado && !ESTADOS.has(estado)) {
        diagnostico && (diagnostico.motivo = 'campo "estado" ausente ou fora de aprovado | reprovado');
        return null;
    }
    const texto = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
    const conf = typeof bruto.confianca === 'number' && bruto.confianca >= 0 && bruto.confianca <= 1 ? bruto.confianca : undefined;
    return {
        itens,
        estadoDoModelo: ESTADOS.has(estado) ? estado as 'aprovado' | 'reprovado' : undefined,
        confianca: conf,
        motivo: texto(bruto.motivo, 1000),
        // Relato opcional, só para observação: vazio, nulo ou de outro tipo é o mesmo que omitido. Nunca descarta o veredito (S581).
        faltou: texto(bruto.faltou),
        dificuldade: texto(bruto.dificuldade),
        extras: nomesExtras.length
            ? Object.fromEntries(nomesExtras.map(n => [n, texto(bruto[n], 2000)]).filter(([, v]) => v !== undefined)) as Record<string, string>
            : undefined,
    };
}

/** Estado derivado dos itens (agregacao 'itens'). */
export function agregarPorItens(itens: ItemJulgado[]): EstadoDoVeredito {
    if (itens.some(i => i.confere === 'nao')) return 'reprovado';
    if (itens.some(i => i.confere === 'sem_evidencia')) return 'nao_avaliavel';
    return 'aprovado';
}

// ── Pré-verificações determinísticas ─────────────────────────────────────────────────────────────

/**
 * Normalização só TIPOGRÁFICA para conferir a citação — nunca de sentido: Unicode compatível (NFKC), marcas de markdown, aspas
 * e apóstrofos de todos os tipos, traços/sinais de menos (– — − ‐), caracteres invisíveis e espaços especiais. Sem isso, um
 * "−0,43%" com sinal de menos Unicode reprovava uma citação correta, e o modelo gastava minutos conferindo letra por letra
 * (produção, 10/10/2026: 65 mil caracteres de raciocínio, 178 s, nenhum JSON).
 */
const normalizar = (s: string): string => s
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\*\*|`/g, '')
    .replace(/[“”„‟«»"‘’‚‛']/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * O texto como ele é, sem o escape do JSON (`\\` → `\`, `\"` → `"`, `\n` → quebra, `\uXXXX` → o caractere). Os argumentos de
 * uma chamada de ferramenta entram nas evidências como JSON (`descreverArgumentos`), e o juiz cita o VALOR — um caminho do
 * Windows, `C:\Users\…`, que no prompt aparece como `C:\\Users\\…`. É forma de representação, não de sentido.
 */
const semEscapeDoJson = (s: string): string => s.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_m, c: string) =>
    c[0] === 'u' ? String.fromCharCode(parseInt(c.slice(1), 16))
        : ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[c] ?? c);

/**
 * O trecho citado existe literalmente nas fontes? Fragmentos separados por "…" conferidos um a um, contra a fonte como está e
 * contra a fonte sem o escape do JSON. Evidência (produção, 19/10/2026, "salvar na memória"): o juiz aprovou 9 de 9 itens, 2
 * citações de caminho do Windows copiadas dos argumentos do `memory_write` não conferiam por causa do escape, e a resposta
 * correta virou "não avaliável" para a usuária.
 */
export function citacaoExiste(trecho: string, fontes: string[]): boolean {
    const { partes, ausentes } = conferirCitacao(trecho, fontes);
    return partes > 0 && ausentes.length === 0;
}

/** Os pedaços da citação que não estão nas fontes, como o modelo os escreveu — o fato que o pedido de nova citação mostra. */
export function pedacosAusentes(trecho: string, fontes: string[]): string[] {
    return conferirCitacao(trecho, fontes).ausentes;
}

/** Menos que isto não prova nada sozinho ("13" está em qualquer texto grande). */
export const MINIMO_DO_TRECHO = 4;

/** Um sinal de menos (não o traço de intervalo) logo antes do número, com ou sem moeda no meio. */
const SINAL_ANTES = /(?:^|[\s([{:=,;|"']|\p{Sc})-(?:\p{L}{0,3}\p{Sc} ?)?$/u;

/**
 * Zeros que abrem um número solto: "0122". Não valem depois de sinal ("-05"), hora ("19:05"), casa decimal ("0,075") nem milhar com
 * espaço ou apóstrofo ("1 005"), onde o que vem antes muda o valor.
 */
const ZERO_A_ESQUERDA = /(?:^|(?<!\d)[([{"=;|/>]|(?<!(?:^|[^\p{L}\d])\d{1,3}|\p{Sc})\s)0+$/u;

/**
 * O trecho [ini, fim) corta um número ou uma palavra ao meio? Olha só a vizinhança dele, e recusa o que é corte na leitura mais provável:
 * - dígito colado em dígito: "75" em "1750", "erros=7" em "erros=75". Zero à esquerda não muda o valor: "122" em "0122" passa;
 * - dígito e ponto antes: "25 ms" em "1.25 ms", "750,00" em "R$ 1.750,00". O fim de versão, data ou IP também: copie inteiro;
 * - ponto com três dígitos depois, milhar ou decimal: "R$ 1" em "R$ 1.750,00". Fração de segundo, carimbo e versão passam quando o
 *   número antes do ponto não tem cara de milhar: "19:15:05.123", "1766700905.123", "120.0.6099.109". Sem exatamente três dígitos
 *   depois também passam: "Node 20" em "Node 20.11" e "1" em "1.25" têm a mesma forma;
 * - vírgula com três dígitos depois, em valor com símbolo de moeda: "750.00" em "$1,750.00";
 * - sinal de menos, com ou sem moeda: "5 graus" em "-5 graus", "R$ 750,00" em "-R$ 750,00" ("3-5" é intervalo). O traço colado de
 *   uma lista ("-5 camisas") tem a mesma forma e também é recusado;
 * - palavra, só no pedaço curto: "ok" em "token". No longo, é cópia que parou no meio.
 * No resto, ponto e vírgula não decidem: em "2026-12-25,350" separam campos, em "7,75" não, e a forma não diz qual é.
 */
function cortaAoMeio(texto: string, ini: number, fim: number, curto: boolean): boolean {
    const antes = texto.slice(Math.max(0, ini - 24), ini), depois = texto.slice(fim, fim + 5);
    const comeco = texto.slice(ini, ini + 8), ateOFim = texto.slice(Math.max(0, fim - 24), fim);
    if (/^\d/.test(comeco) && /\d\.?$/.test(antes) && !ZERO_A_ESQUERDA.test(antes)) return true;
    if (/^(?:\p{L}{0,3}\p{Sc} ?)?\d/u.test(comeco) && SINAL_ANTES.test(antes)) return true;
    if (/^\d{3}(?!\d)/.test(comeco) && /\p{Sc} ?\d{1,3}(?:,\d{3})*,$/u.test(antes)) return true;
    if (/\d$/.test(ateOFim) && /^\d/.test(depois)) return true;
    if (/^\.\d{3}(?!\d)/.test(depois) && /(?:^|\D)\d{1,3}$/.test(ateOFim) && !/\d[.:]\d{1,2}$/.test(ateOFim)) return true;
    if (/^,\d{3}(?!\d)/.test(depois) && /\p{Sc} ?\d{1,3}(?:,\d{3})*$/u.test(ateOFim)) return true;
    return curto && (/\p{L}$/u.test(antes) && /^\p{L}/u.test(comeco) || /\p{L}$/u.test(ateOFim) && /^\p{L}/u.test(depois));
}

/** O pedaço está no texto, inteiro? */
function contem(texto: string, pedaco: string): boolean {
    for (let i = texto.indexOf(pedaco); i >= 0; i = texto.indexOf(pedaco, i + 1)) {
        if (!cortaAoMeio(texto, i, i + pedaco.length, pedaco.length < MINIMO_DO_TRECHO)) return true;
    }
    return false;
}

/**
 * `partes`: pedaços que bastam como prova. Um pedaço curto não basta, mas também precisa existir: em `["p50=120 ms", "75"]` o "75"
 * inventado passava de carona no trecho verdadeiro. Só pontuação (o ")" que sobra de um corte) não diz nada e fica de fora.
 */
function conferirCitacao(trecho: string, fontes: string[]): { partes: number; ausentes: string[] } {
    const texto = fontes.join('\n');
    const alvos = [normalizar(texto), normalizar(semEscapeDoJson(texto))];
    const partes = trecho.split(/…|\.\.\./).filter(p => /[\p{L}\p{N}]/u.test(p) || normalizar(p).length >= MINIMO_DO_TRECHO);
    return { partes: partes.filter(p => normalizar(p).length >= MINIMO_DO_TRECHO).length, ausentes: partes.filter(p => !alvos.some(a => contem(a, normalizar(p)))).map(p => p.trim()) };
}
