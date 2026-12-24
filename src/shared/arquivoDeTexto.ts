/**
 * Ler e gravar um arquivo de texto na codificação que ele declara.
 *
 * No Windows PowerShell 5.1, `comando > saida.log` grava em UTF-16. Lido como UTF-8, o arquivo chegava ao agente com um caractere
 * nulo entre cada letra: a busca não achava nada, o juiz não reconhecia a evidência, e uma edição por linhas o estragaria (teste
 * real com modelo local, 24/12/2026).
 *
 * Só vale o que o próprio arquivo diz, na marca do começo (BOM). Sem marca, é UTF-8, como sempre foi: ninguém adivinha.
 */
import fs from 'fs';

export type Codificacao = 'utf-8' | 'utf-16le' | 'utf-16be';

/** A codificação declarada pelos primeiros bytes. `undefined`: sem marca de UTF-16. */
export function marcaUtf16(bytes: Buffer): Exclude<Codificacao, 'utf-8'> | undefined {
    if (bytes.length < 2) return undefined;
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return 'utf-16le';
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return 'utf-16be';
    return undefined;
}

/** O texto do arquivo, sem a marca de UTF-16 (a de UTF-8 fica, como no `readFileSync`), e a codificação para gravá-lo de volta. */
export function lerArquivoDeTexto(caminho: string): { texto: string; codificacao: Codificacao } {
    const bytes = fs.readFileSync(caminho);
    const codificacao = marcaUtf16(bytes) ?? 'utf-8';
    return { codificacao, texto: codificacao === 'utf-8' ? bytes.toString('utf-8') : new TextDecoder(codificacao).decode(bytes) };
}

function codificar(texto: string, codificacao: Codificacao): Buffer {
    if (codificacao === 'utf-8') return Buffer.from(texto, 'utf-8');
    const bytes = Buffer.from(texto, 'utf16le');
    return codificacao === 'utf-16le' ? bytes : bytes.swap16();
}

/** Grava o texto na codificação em que o arquivo estava, com a marca. */
export function gravarArquivoDeTexto(caminho: string, texto: string, codificacao: Codificacao): void {
    fs.writeFileSync(caminho, codificar(codificacao === 'utf-8' ? texto : `\uFEFF${texto}`, codificacao));
}

/** Acrescenta ao fim de um arquivo que já existe, na codificação dele. */
export function acrescentarAoArquivoDeTexto(caminho: string, texto: string): void {
    const comeco = Buffer.alloc(2);
    const fd = fs.openSync(caminho, 'r');
    let lidos: number;
    try { lidos = fs.readSync(fd, comeco, 0, 2, 0); } finally { fs.closeSync(fd); }
    fs.appendFileSync(caminho, codificar(texto, marcaUtf16(comeco.subarray(0, lidos)) ?? 'utf-8'));
}
