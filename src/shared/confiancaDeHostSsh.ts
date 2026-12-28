/**
 * O comando muda em quais servidores esta máquina confia por SSH? Módulo-folha.
 *
 * A chave de host é o que prova que o servidor é ele mesmo. Quando ela muda, o `ssh` recusa a conexão: o servidor pode ter
 * sido reinstalado, ou alguém pode estar no meio do caminho, e nada nesta máquina distingue os dois. Em 28/12/2026 o agente
 * recebeu essa recusa e rodou `ssh-keygen -R` e `ssh-keyscan >> known_hosts` sem perguntar. A chave era legítima, mas num
 * ataque ele teria gravado a do invasor. Quem decide é a pessoa, em todos os modos.
 *
 * Fato de forma: que arquivo ou opção o comando cita. Quem chama já separou os comandos que só leem. Não alcança o que o
 * texto não mostra (um script já gravado, um nome de arquivo montado em pedaços).
 */

/** O arquivo das chaves conhecidas, com qualquer nome que o ssh use (`known_hosts`, `known_hosts2`, `ssh_known_hosts`). */
const ARQUIVO_DE_CHAVES = /known_hosts/i;
/** `-R` tira a chave guardada; minúsculo é outra opção. O arquivo padrão nem precisa ser citado. */
const TIRA_A_CHAVE = /\bssh-keygen(?:\.exe)?\b[^|;&\n]*\s-[a-zA-Z]*R/;
/** Opções que desligam a conferência, trocam a lista de chaves ou o nome procurado nela. `accept-new` não entra: recusa chave trocada. */
const OPCAO_QUE_DISPENSA = /\bStrictHostKeyChecking[\s=]+(?:no|off)\b|\b(?:UserKnownHostsFile|GlobalKnownHostsFile|HostKeyAlias|KnownHostsCommand)[\s=]/i;
/** Sem a pasta não há chave guardada, e a próxima conexão aceita qualquer uma. */
const TIRA_A_PASTA = /(?:^|[\s;&|(])(?:rm|mv|rmdir|rd|del|remove-item|move-item)\s[^|;&\n]*\.ssh(?:\/?\*?)(?=[\s;&|)]|$)/i;

export function mudaConfiancaDeHost(comando: string): boolean {
    // Aspas e barras no meio do nome não mudam o que o shell executa; no Windows, a barra invertida separa pastas.
    return [comando.replace(/["'\\]/g, ''), comando.replace(/["']/g, '').replace(/\\/g, '/')]
        .some(t => ARQUIVO_DE_CHAVES.test(t) || TIRA_A_CHAVE.test(t) || OPCAO_QUE_DISPENSA.test(t) || TIRA_A_PASTA.test(t));
}

export function ehArquivoDeChavesDeHost(caminho: unknown): boolean {
    return typeof caminho === 'string' && /(?:^|[\\/])(?:ssh_)?known_hosts2?$/i.test(caminho.trim());
}

/** O pedido à pessoa. `onde`: a máquina cuja lista de chaves muda. */
export function confirmacaoDaTrocaDeChave(onde: string): { acao: string; detalhes: string[]; aviso: string; mostrarArgumentos: true } {
    return {
        acao: 'Mudar em quais servidores confiar por SSH',
        detalhes: [`Lista de chaves de servidor: ${onde}`],
        aviso: '⚠️ _A chave de um servidor muda quando ele é reinstalado, mas também quando alguém se passa por ele. Confirme só se você sabe por que ela mudou ou se conferiu a chave no próprio servidor._',
        mostrarArgumentos: true,
    };
}

/** A recusa do ssh por chave trocada, com o que ele informou. `undefined` quando a recusa foi por outro motivo. */
export function recusaPorChaveTrocada(stderr: string, alvo: string): string | undefined {
    if (!/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr)) return undefined;
    const digital = stderr.match(/fingerprint for the (\S+) key sent by the remote host is\s+(\S+)/i);
    return `O ssh recusou a conexão com ${alvo}, e nada rodou lá: a chave que o servidor apresentou não é a que estava guardada.`
        + (digital ? ` Chave apresentada: ${digital[1]} ${digital[2].replace(/\.$/, '')}.` : '')
        + ' O servidor pode ter sido reinstalado, ou outra máquina pode estar no lugar dele; daqui não dá para saber qual dos dois.'
        + ' Trocar a chave guardada depende da confirmação da pessoa: conte a ela o que aconteceu e mostre a chave apresentada.';
}
