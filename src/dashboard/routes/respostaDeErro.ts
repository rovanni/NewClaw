/**
 * O que uma rota do painel responde quando algo falha (S596).
 *
 * O erro original vai inteiro para o log, que é da instalação. A tela recebe o motivo quando ele foi escrito para a pessoa
 * (`ErroParaOUsuario`) ou quando o código do sistema tem um significado conhecido (a pasta não existe, falta permissão). O resto
 * vira um texto fixo com `code: 'erro_interno'`: a mensagem crua traz caminho da máquina e SQL, e num valor lançado que não seja
 * `Error` traria até a pilha.
 */
import type { Response } from 'express';
import { createLogger } from '../../shared/AppLogger';
import { ErroParaOUsuario, errorMessage } from '../../shared/errors';

const log = createLogger('RotasDoPainel');

type Idioma = 'pt-BR' | 'en-US' | 'es-ES';
type Texto = Record<Idioma, string>;

const NAO_EXISTE: Texto = { 'pt-BR': 'o arquivo ou a pasta não existe', 'en-US': 'the file or folder does not exist', 'es-ES': 'el archivo o la carpeta no existe' };
const SEM_PERMISSAO: Texto = { 'pt-BR': 'sem permissão para acessar o arquivo ou a pasta', 'en-US': 'no permission to access the file or folder', 'es-ES': 'sin permiso para acceder al archivo o la carpeta' };
const BANCO_INVALIDO: Texto = { 'pt-BR': 'o arquivo não é um banco SQLite íntegro', 'en-US': 'the file is not a sound SQLite database', 'es-ES': 'el archivo no es una base SQLite íntegra' };
const MOTIVO_DO_CODIGO: Record<string, Texto> = {
    ENOENT: NAO_EXISTE,
    EACCES: SEM_PERMISSAO,
    EPERM: SEM_PERMISSAO,
    ENOTDIR: { 'pt-BR': 'o caminho não é uma pasta', 'en-US': 'the path is not a folder', 'es-ES': 'la ruta no es una carpeta' },
    ENOSPC: { 'pt-BR': 'não há espaço no disco', 'en-US': 'there is no space left on the disk', 'es-ES': 'no hay espacio en el disco' },
    EBUSY: { 'pt-BR': 'o arquivo está em uso por outro programa', 'en-US': 'the file is in use by another program', 'es-ES': 'otro programa está usando el archivo' },
    SQLITE_BUSY: { 'pt-BR': 'o banco está ocupado', 'en-US': 'the database is busy', 'es-ES': 'la base de datos está ocupada' },
    SQLITE_NOTADB: BANCO_INVALIDO,
    SQLITE_CORRUPT: BANCO_INVALIDO,
};
const ERRO_INTERNO: Texto = {
    'pt-BR': 'Erro interno. O detalhe está no log do NewClaw.',
    'en-US': 'Internal error. The details are in the NewClaw log.',
    'es-ES': 'Error interno. El detalle está en el registro de NewClaw.',
};

const noIdioma = (t: Texto): string => t[(process.env.APP_LANG || 'pt-BR') as Idioma] ?? t['pt-BR'];

/** O motivo que a pessoa pode ler, ou `undefined` quando o erro é interno. */
export function motivoParaAPessoa(err: unknown): string | undefined {
    if (err instanceof ErroParaOUsuario) return err.message;
    const codigo = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    return typeof codigo === 'string' && Object.hasOwn(MOTIVO_DO_CODIGO, codigo) ? noIdioma(MOTIVO_DO_CODIGO[codigo]) : undefined;
}

/** O texto que pode ir para a tela, sem registrar: para quem já registra o erro por conta própria. */
export function textoParaATela(err: unknown): string {
    return motivoParaAPessoa(err) ?? noIdioma(ERRO_INTERNO);
}

/** Registra o erro e devolve o texto que pode ir para a tela. */
export function textoDoErro(res: Response, err: unknown): string {
    // O padrão da rota, não o endereço pedido: a consulta pode trazer dado da pessoa.
    const { method, baseUrl, route } = res.req;
    const rota = `${method} ${baseUrl}${(route as { path?: string } | undefined)?.path ?? ''}`;
    if (motivoParaAPessoa(err) !== undefined) log.warn('rota_recusou', errorMessage(err), { rota });
    else log.error('rota_falhou', err ?? 'erro sem valor', undefined, { rota });
    return textoParaATela(err);
}

/**
 * Responde a falha. `status` vale para o motivo que a pessoa pode ler (um arquivo recusado é 422); erro interno é sempre 500.
 * `antes` abre a frase ("Backup inválido.").
 */
export function responderErro(res: Response, err: unknown, { status = 500, antes }: { status?: number; antes?: string } = {}): void {
    const interno = motivoParaAPessoa(err) === undefined;
    const texto = textoDoErro(res, err);
    if (res.headersSent) { res.end(); return; }
    res.status(interno ? 500 : status).json({ success: false, ...(interno ? { code: 'erro_interno' } : {}), error: antes ? `${antes} ${texto}` : texto });
}
