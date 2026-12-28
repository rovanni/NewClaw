import { createHmac, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { applyEnvUpdates } from './envSerializer';
import { ehNomeGeradoPeloCofre, mascararSegredos, ocultarCredenciais } from './segredos';

/**
 * Os argumentos de uma chamada de ferramenta, em texto, para quem decide (os juízes). Módulo-folha.
 *
 * Os juízes de qualidade e de resultado do passo viam só a SAÍDA da ferramenta ("atualizado") e relataram, no campo `faltou`, que
 * não conseguiam conferir o conteúdo gravado — que estava nos argumentos da chamada. Uma pessoa que audita o passo veria o que foi
 * pedido à ferramenta. Valores de texto muito longos (ex.: o conteúdo de um arquivo grande) são cortados POR VALOR, com o corte
 * declarado com os números — nunca em silêncio e nunca a ponto de estourar o prompt.
 */
const LIMITE_POR_VALOR = 2000;

export function descreverArgumentos(args: unknown, limitePorValor: number = LIMITE_POR_VALOR): string | undefined {
    if (args === undefined || args === null) return undefined;
    // Os rastros guardam os argumentos já como texto JSON: lê de volta para cortar POR VALOR (texto puro segue como está).
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* texto puro */ } }
    const cortar = (v: unknown): unknown => {
        if (typeof v === 'string') {
            return v.length > limitePorValor
                ? `${v.slice(0, limitePorValor)}[… trecho: primeiros ${limitePorValor} de ${v.length} caracteres — o corte é do sistema, não do dado]`
                : v;
        }
        if (Array.isArray(v)) return v.map(cortar);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, cortar(x)]));
        return v;
    };
    try {
        const texto = JSON.stringify(cortar(args));
        return texto && texto !== '{}' && texto !== '[]' ? texto : undefined;
    } catch {
        return undefined;
    }
}

const MAXIMO_DA_EXECUCAO = 160;

/**
 * A linha que a pessoa lê sobre uma chamada que rodou (`ToolResult.execucao`): o que foi chamado, sem senha e cortado no tamanho de
 * uma linha, e como terminou, quando não foi bem. A senha sai antes do corte: pela metade ela não seria reconhecida.
 */
export function linhaDaExecucao(tipo: string, texto: string, fim = ''): string {
    const limpo = ocultarCredenciais(mascararSegredos(texto)).texto.replace(/\s+/g, ' ').trim();
    return `${tipo}: ${limpo.length > MAXIMO_DA_EXECUCAO ? `${limpo.slice(0, MAXIMO_DA_EXECUCAO)}…` : limpo}${fim ? ` (${fim})` : ''}`;
}

/** Os argumentos para quem lê o registro. O conteúdo de um `write` é o arquivo inteiro: fica o tamanho, como fato. */
export function argumentosParaMostrar(ferramenta: string, args: Record<string, unknown> | undefined): string {
    const vistos = ferramenta === 'write' && typeof args?.['content'] === 'string'
        ? { ...args, content: `[conteúdo gravado: ${args['content'].length} caracteres]` }
        : args;
    try { const s = JSON.stringify(vistos ?? {}); return s === '{}' ? '' : s; } catch { return ''; }
}

/**
 * A mesma linha para uma chamada da qual só se têm a ferramenta e os argumentos. Cada texto é limpo antes de virar JSON: lá a aspa
 * vira `\"`, e `--password="x"` deixa de ser reconhecido. O JSON é limpo de novo, porque o nome do campo também conta (`"senha":"x"`).
 */
export function linhaDaChamada(ferramenta: string, args: Record<string, unknown> | undefined, fim = ''): string {
    const limpar = (v: unknown): unknown => typeof v === 'string' ? ocultarCredenciais(mascararSegredos(v)).texto
        : Array.isArray(v) ? v.map(limpar)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, limpar(x)]))
        : v;
    return linhaDaExecucao(ferramenta, argumentosParaMostrar(ferramenta, limpar(args) as Record<string, unknown> | undefined), fim);
}

/**
 * O argumento que pode ser uma senha (`ToolExecutor.argumentosSigilosos`: o que se digita numa página) fora da execução.
 *
 * Só quem executa a chamada, o plano ainda não cumprido e o pedido de aprovação à espera têm o valor. Em todo registro
 * (tentativa, chave de repetição, transcrição, rastro, log, juiz) fica uma marca no lugar dele: o tamanho e um código que só
 * esta instalação sabe calcular. O código distingue dois valores do mesmo tamanho. Um resumo comum (SHA) também distinguiria,
 * mas quem tivesse o banco testaria senhas até achar a que dá o mesmo resumo; com a chave fora do banco, não consegue.
 */
export const CHAVE_DOS_ARGUMENTOS = 'ARGUMENTOS_SIGILOSOS_SECRET';
/** Sem a chave guardada (instalação sem `.env`, testes), a marca vale até o processo terminar. */
const CHAVE_DO_PROCESSO = randomBytes(32).toString('hex');

const MARCA = /\[\d+ caracteres não guardados(?: · [0-9a-f]{12})?\]/;
const MARCA_INTEIRA = new RegExp(`^${MARCA.source}$`);
const TODAS_AS_MARCAS = new RegExp(MARCA.source, 'g');
/** O marcador do cofre (ADR-019) já não é o valor, e diz ao planejador qual senha usar de novo. */
const SO_O_MARCADOR_DO_COFRE = /^<SEGREDO:[A-Za-z0-9_]+>$/;

const sigilososPorFerramenta = new Map<string, readonly string[]>();

/** Chamado pelo registro de ferramentas: quem declara o que é sigiloso é a própria ferramenta. */
export function registrarSigilosos(ferramenta: string, nomes: readonly string[] | undefined): void {
    if (nomes?.length) sigilososPorFerramenta.set(ferramenta, nomes);
}

function marcaDoValor(valor: unknown): unknown {
    if (valor === null || valor === '') return valor;
    const texto = typeof valor === 'string' ? valor : JSON.stringify(valor);
    // O nome de um segredo ("senha_2") também não é o valor: a chamada é recusada, e o registro mostra o que o modelo errou.
    if (typeof valor === 'string' && (MARCA_INTEIRA.test(valor) || SO_O_MARCADOR_DO_COFRE.test(valor) || ehNomeGeradoPeloCofre(valor))) return valor;
    const codigo = createHmac('sha256', process.env[CHAVE_DOS_ARGUMENTOS] || CHAVE_DO_PROCESSO)
        .update(`${typeof valor}:${texto}`).digest('hex').slice(0, 12);
    return `[${texto.length} caracteres não guardados · ${codigo}]`;
}

/**
 * Os argumentos de uma chamada como podem ser registrados. Aceita também o texto JSON deles. Limpar duas vezes dá o mesmo
 * resultado, e sem nada a limpar devolve o próprio objeto.
 */
export function semSigilosos<T>(ferramenta: string, args: T, sigilosos: readonly string[] = sigilososPorFerramenta.get(ferramenta) ?? []): T {
    if (sigilosos.length === 0 || args === undefined || args === null) return args;
    if (typeof args === 'string') {
        let lidos: unknown;
        try { lidos = JSON.parse(args); } catch { /* não é JSON: não dá para separar o valor do resto */ }
        return (lidos && typeof lidos === 'object' ? JSON.stringify(semSigilosos(ferramenta, lidos, sigilosos)) : marcaDoValor(args)) as T;
    }
    if (typeof args !== 'object') return args;
    const originais = args as Record<string, unknown>;
    const trocados = sigilosos.filter(n => originais[n] !== undefined).map(n => [n, marcaDoValor(originais[n])] as const)
        .filter(([n, v]) => v !== originais[n]);
    return trocados.length === 0 ? args : { ...originais, ...Object.fromEntries(trocados) } as T;
}

/** O texto com outra coisa no lugar da marca, para quem não deve ler nem repetir o código dela. */
export function trocarMarcas(texto: string, por: string): string {
    return texto.replace(TODAS_AS_MARCAS, por);
}

const LETRA_OU_NUMERO = /[\p{L}\p{N}]/u;
/** Abaixo disso o "valor" casaria com pedaços de qualquer texto ("SP", "12"). */
const MENOR_VALOR_PROCURADO = 4;

/**
 * Os valores que estas chamadas digitaram, achados nestes textos. A pessoa pode ter escrito o valor no pedido ("digite X no
 * campo"), e a marca, sozinha, não diz qual pedaço do pedido é ele: aqui cada trecho do mesmo tamanho é marcado e comparado.
 */
export function valoresMarcados(textos: readonly string[], argumentos: readonly unknown[]): string[] {
    const marcas = new Set(argumentos.flatMap(a => (typeof a === 'string' ? a : JSON.stringify(a) ?? '').match(TODAS_AS_MARCAS) ?? []));
    const achados = new Set<string>();
    for (const marca of marcas) {
        const n = parseInt(marca.slice(1), 10);
        if (n < MENOR_VALOR_PROCURADO) continue;
        for (const texto of textos) {
            const corta = (i: number): boolean => i > 0 && i < texto.length && LETRA_OU_NUMERO.test(texto[i - 1]) && LETRA_OU_NUMERO.test(texto[i]);
            for (let i = 0; i + n <= texto.length; i++) {
                if (corta(i) || corta(i + n)) continue;   // no meio de uma palavra não começa nem termina valor nenhum
                const trecho = texto.slice(i, i + n);
                if (!achados.has(trecho) && marcaDoValor(trecho) === marca) achados.add(trecho);
            }
        }
    }
    return [...achados];
}

/** O nome do argumento sigiloso que traz a marca do registro em vez do valor, quando o modelo a copia do histórico. */
export function argumentoComMarca(args: Record<string, unknown>, sigilosos: readonly string[] | undefined): string | undefined {
    return sigilosos?.find(n => typeof args[n] === 'string' && MARCA.test(args[n] as string));
}

/**
 * Cria a chave das marcas no `.env`, uma vez por instalação. Fica fora do cofre (`SEGREDO_*`), para nenhum marcador a entregar a
 * uma ferramenta, e fora do banco, onde estão as marcas. Sem `.env` nada é criado. Devolve o que quem chama deve avisar.
 */
export function garantirChaveDosArgumentos(pasta: string): string | undefined {
    if (process.env[CHAVE_DOS_ARGUMENTOS]) return undefined;
    const semChave = `${CHAVE_DOS_ARGUMENTOS} não está definida: depois de reiniciar, uma ação já aprovada com valor sigiloso pode pedir aprovação de novo`;
    const arquivo = path.join(pasta, '.env');
    try {
        if (!fs.existsSync(arquivo)) return `${semChave} (não há .env para guardá-la)`;
        const chave = randomBytes(32).toString('hex');
        const { content } = applyEnvUpdates(fs.readFileSync(arquivo, 'utf-8'), { [CHAVE_DOS_ARGUMENTOS]: chave });
        fs.writeFileSync(arquivo, content);
        process.env[CHAVE_DOS_ARGUMENTOS] = chave;
        return undefined;
    } catch (e) {
        return `${semChave} (.env não gravado: ${(e as NodeJS.ErrnoException).code ?? e})`;
    }
}
