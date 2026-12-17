/**
 * avaliadorDaCondicao — regras objetivas do nível 0 das responsabilidades delegadas (ADR-056, seções 4 e 3.3).
 *
 * Funções puras, sem I/O e sem modelo. "Determinismo valida, LLM interpreta": aqui só entram propriedades objetivas de
 * itens estruturados (item novo, item mudou, comparação de campo, pertencer a uma lista). Nada de regex sobre texto.
 *
 * Regra de ausência (`NUNCA_ADIVINHAR.md`): campo ausente ou de tipo diferente do que a comparação exige não é
 * "falso" — é `indeterminado`, com o motivo. Quem consome decide o que fazer com a indeterminação; o avaliador não
 * escolhe por ele.
 *
 * Cada resultado traz os valores comparados, para a explicação ("por que você me avisou disso?", ADR seção 11).
 */
import crypto from 'crypto';

/** Um item observado numa fonte: objeto JSON. Código de saída e status HTTP chegam como campos (RD-2). */
export type Item = Record<string, unknown>;

export type Operador = '>=' | '>' | '<=' | '<' | '==' | '!=';

export type Condicao =
    | { tipo: 'item_novo' }
    | { tipo: 'item_mudou'; campos?: string[] }
    | { tipo: 'comparar'; campo: string; operador: Operador; valor: number | string | boolean }
    | { tipo: 'em_lista'; campo: string; valores: Array<string | number | boolean> }
    | { tipo: 'todas'; condicoes: Condicao[] }
    | { tipo: 'alguma'; condicoes: Condicao[] };

/** O que se sabe do item em relação ao que a fonte já tinha visto. */
export interface ContextoDoItem {
    novo: boolean;
    /** Campos de primeiro nível que mudaram desde a última observação (vazio se novo ou igual). */
    camposMudados: string[];
}

export type Veredito = 'verdadeiro' | 'falso' | 'indeterminado';

/** Um passo da avaliação, para explicar depois o que foi comparado com o quê. */
export interface Comparacao {
    condicao: string;
    campo?: string;
    observado?: unknown;
    esperado?: unknown;
    veredito: Veredito;
    motivo?: string;
}

export interface ResultadoDaCondicao {
    veredito: Veredito;
    comparacoes: Comparacao[];
}

/** JSON com chaves ordenadas em todos os níveis: o mesmo conteúdo sempre dá o mesmo texto. */
export function jsonEstavel(valor: unknown): string {
    if (valor === null || typeof valor !== 'object') return JSON.stringify(valor ?? null);
    if (Array.isArray(valor)) return `[${valor.map(jsonEstavel).join(',')}]`;
    const obj = valor as Record<string, unknown>;
    const chaves = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
    return `{${chaves.map(k => `${JSON.stringify(k)}:${jsonEstavel(obj[k])}`).join(',')}}`;
}

export function hashEstavel(valor: unknown): string {
    return crypto.createHash('sha256').update(jsonEstavel(valor)).digest('hex');
}

/** Lê um campo por caminho com pontos ("a.b.c"). `undefined` quando algum trecho não existe. */
export function lerCampo(item: Item, caminho: string): unknown {
    let atual: unknown = item;
    for (const parte of caminho.split('.')) {
        if (atual === null || typeof atual !== 'object' || Array.isArray(atual)) return undefined;
        atual = (atual as Record<string, unknown>)[parte];
    }
    return atual;
}

function compararValores(observado: unknown, operador: Operador, esperado: number | string | boolean): { veredito: Veredito; motivo?: string } {
    if (observado === undefined || observado === null) return { veredito: 'indeterminado', motivo: 'campo ausente' };
    if (operador === '==' || operador === '!=') {
        if (typeof observado !== typeof esperado) {
            return { veredito: 'indeterminado', motivo: `tipo ${typeof observado}, esperado ${typeof esperado}` };
        }
        const igual = observado === esperado;
        return { veredito: (operador === '==' ? igual : !igual) ? 'verdadeiro' : 'falso' };
    }
    // Ordem só entre números. Texto numérico ("70") não é convertido: a fonte declara o tipo, o avaliador não supõe.
    if (typeof observado !== 'number' || typeof esperado !== 'number' || !Number.isFinite(observado)) {
        return { veredito: 'indeterminado', motivo: `comparação "${operador}" exige número; observado ${typeof observado}` };
    }
    const r = operador === '>=' ? observado >= esperado
        : operador === '>' ? observado > esperado
        : operador === '<=' ? observado <= esperado
        : observado < esperado;
    return { veredito: r ? 'verdadeiro' : 'falso' };
}

/** Combina vereditos: `todas` é falso se algum for falso; `alguma` é verdadeiro se algum for verdadeiro. */
function combinar(vereditos: Veredito[], modo: 'todas' | 'alguma'): Veredito {
    if (modo === 'todas') {
        if (vereditos.includes('falso')) return 'falso';
        return vereditos.includes('indeterminado') ? 'indeterminado' : 'verdadeiro';
    }
    if (vereditos.includes('verdadeiro')) return 'verdadeiro';
    return vereditos.includes('indeterminado') ? 'indeterminado' : 'falso';
}

export function avaliarCondicao(condicao: Condicao, item: Item, contexto: ContextoDoItem): ResultadoDaCondicao {
    switch (condicao.tipo) {
        case 'item_novo':
            return { veredito: contexto.novo ? 'verdadeiro' : 'falso', comparacoes: [{ condicao: 'item_novo', veredito: contexto.novo ? 'verdadeiro' : 'falso' }] };
        case 'item_mudou': {
            const alvo = condicao.campos && condicao.campos.length > 0
                ? contexto.camposMudados.filter(c => condicao.campos!.includes(c))
                : contexto.camposMudados;
            const v: Veredito = !contexto.novo && alvo.length > 0 ? 'verdadeiro' : 'falso';
            return { veredito: v, comparacoes: [{ condicao: 'item_mudou', observado: alvo, esperado: condicao.campos ?? 'qualquer campo', veredito: v }] };
        }
        case 'comparar': {
            const observado = lerCampo(item, condicao.campo);
            const { veredito, motivo } = compararValores(observado, condicao.operador, condicao.valor);
            return {
                veredito,
                comparacoes: [{ condicao: `${condicao.campo} ${condicao.operador} ${JSON.stringify(condicao.valor)}`, campo: condicao.campo, observado, esperado: condicao.valor, veredito, ...(motivo ? { motivo } : {}) }],
            };
        }
        case 'em_lista': {
            const observado = lerCampo(item, condicao.campo);
            let veredito: Veredito;
            let motivo: string | undefined;
            if (observado === undefined || observado === null) { veredito = 'indeterminado'; motivo = 'campo ausente'; }
            else if (!['string', 'number', 'boolean'].includes(typeof observado)) { veredito = 'indeterminado'; motivo = `tipo ${typeof observado} não é comparável com a lista`; }
            else veredito = condicao.valores.includes(observado as string | number | boolean) ? 'verdadeiro' : 'falso';
            return {
                veredito,
                comparacoes: [{ condicao: `${condicao.campo} em ${JSON.stringify(condicao.valores)}`, campo: condicao.campo, observado, esperado: condicao.valores, veredito, ...(motivo ? { motivo } : {}) }],
            };
        }
        case 'todas':
        case 'alguma': {
            if (condicao.condicoes.length === 0) {
                return { veredito: 'indeterminado', comparacoes: [{ condicao: condicao.tipo, veredito: 'indeterminado', motivo: 'lista de condições vazia' }] };
            }
            const partes = condicao.condicoes.map(c => avaliarCondicao(c, item, contexto));
            return { veredito: combinar(partes.map(p => p.veredito), condicao.tipo), comparacoes: partes.flatMap(p => p.comparacoes) };
        }
    }
}

/** Confere a forma de uma condição vinda de fora (criação pela conversa). Devolve o erro, ou `null` se válida. */
export function validarCondicao(condicao: unknown, caminho = 'condicao'): string | null {
    if (!condicao || typeof condicao !== 'object') return `${caminho}: precisa ser um objeto`;
    const c = condicao as Record<string, unknown>;
    switch (c.tipo) {
        case 'item_novo': return null;
        case 'item_mudou':
            return c.campos === undefined || (Array.isArray(c.campos) && c.campos.every(x => typeof x === 'string'))
                ? null : `${caminho}.campos: lista de nomes de campo`;
        case 'comparar':
            if (typeof c.campo !== 'string' || !c.campo) return `${caminho}.campo: obrigatório`;
            if (!['>=', '>', '<=', '<', '==', '!='].includes(String(c.operador))) return `${caminho}.operador: um de >=, >, <=, <, ==, !=`;
            if (!['number', 'string', 'boolean'].includes(typeof c.valor)) return `${caminho}.valor: número, texto ou booleano`;
            if (['>=', '>', '<=', '<'].includes(String(c.operador)) && typeof c.valor !== 'number') return `${caminho}.valor: "${c.operador}" exige número`;
            return null;
        case 'em_lista':
            if (typeof c.campo !== 'string' || !c.campo) return `${caminho}.campo: obrigatório`;
            return Array.isArray(c.valores) && c.valores.length > 0 && c.valores.every(v => ['number', 'string', 'boolean'].includes(typeof v))
                ? null : `${caminho}.valores: lista não vazia de números, textos ou booleanos`;
        case 'todas':
        case 'alguma':
            if (!Array.isArray(c.condicoes) || c.condicoes.length === 0) return `${caminho}.condicoes: lista não vazia`;
            for (let i = 0; i < c.condicoes.length; i++) {
                const erro = validarCondicao(c.condicoes[i], `${caminho}.condicoes[${i}]`);
                if (erro) return erro;
            }
            return null;
        default:
            return `${caminho}.tipo: um de item_novo, item_mudou, comparar, em_lista, todas, alguma`;
    }
}

export interface DiferencaDaObservacao {
    /** Itens com a chave nunca vista. */
    novos: Array<{ chave: string; item: Item }>;
    /** Itens com a chave vista e conteúdo diferente, com os campos de primeiro nível que mudaram. */
    mudados: Array<{ chave: string; item: Item; camposMudados: string[] }>;
    /** Itens iguais ao que já tinha sido visto. */
    iguais: Array<{ chave: string; item: Item }>;
    /** Itens sem a chave declarada: não entram em nenhum grupo, e o motivo fica registrado. */
    semChave: Item[];
    /** Chaves repetidas na mesma observação: só a primeira conta. */
    chavesRepetidas: string[];
    /** O que deve passar a ser o "último visto": chave → { hash, campos }. */
    vistos: Record<string, ItemVisto>;
}

export interface ItemVisto { hash: string; campos: Record<string, string> }

/** Hash por campo de primeiro nível, para dizer depois QUAIS campos mudaram sem guardar o item inteiro. */
function hashesDosCampos(item: Item): Record<string, string> {
    const r: Record<string, string> = {};
    for (const k of Object.keys(item).sort()) r[k] = hashEstavel(item[k]).slice(0, 16);
    return r;
}

/**
 * Compara uma observação com o que a fonte já tinha visto. `campoChave` é o caminho do campo que identifica o item
 * (declarado na fonte). Itens que sumiram da observação não são "removidos" aqui: a fonte pode paginar ou filtrar por
 * horizonte. O "último visto" novo guarda só os itens desta observação.
 */
export function diferencaContraVistos(itens: Item[], campoChave: string, vistos: Record<string, ItemVisto>): DiferencaDaObservacao {
    const r: DiferencaDaObservacao = { novos: [], mudados: [], iguais: [], semChave: [], chavesRepetidas: [], vistos: {} };
    for (const item of itens) {
        const bruto = lerCampo(item, campoChave);
        if (bruto === undefined || bruto === null || (typeof bruto === 'string' && bruto === '')) { r.semChave.push(item); continue; }
        const chave = typeof bruto === 'string' ? bruto : jsonEstavel(bruto);
        if (r.vistos[chave]) { r.chavesRepetidas.push(chave); continue; }
        const atual: ItemVisto = { hash: hashEstavel(item), campos: hashesDosCampos(item) };
        r.vistos[chave] = atual;
        const anterior = vistos[chave];
        if (!anterior) r.novos.push({ chave, item });
        else if (anterior.hash === atual.hash) r.iguais.push({ chave, item });
        else {
            const nomes = new Set([...Object.keys(anterior.campos), ...Object.keys(atual.campos)]);
            const camposMudados = [...nomes].filter(n => anterior.campos[n] !== atual.campos[n]).sort();
            r.mudados.push({ chave, item, camposMudados });
        }
    }
    return r;
}
