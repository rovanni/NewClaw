/**
 * Hora local da máquina, com o fuso medido, como o modelo deve ler. Só formata o que o relógio do Node já sabe; nada aqui
 * converte nem supõe fuso.
 *
 * Nasceu no disparo atrasado do agendador (S489, etapa 4, 19/11/2026: com só o UTC, o modelo escreveu "11h46 UTC" para
 * 11h46 locais). Extraído em 30/11/2026 (ADR-046) quando o planejador passou a receber o "agora": no teste real, "Me
 * avisa amanhã às 15h30" virou um passo `exec_command` com Python só para descobrir a data de amanhã. Os dois lugares dão
 * ao modelo o mesmo fato, e um formato diferente em cada um já seria duas representações dele.
 */

const p = (n: number) => String(n).padStart(2, '0');

/** Fuso da máquina naquele instante, no formato "UTC-03:00". */
export function fusoLocal(d: Date): string {
    const off = -d.getTimezoneOffset();
    return `UTC${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

/** "03/12/2026 09:00 (UTC-03:00)": data e hora locais com o fuso. */
export function horaLocalComFuso(d: Date): string {
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())} (${fusoLocal(d)})`;
}

/**
 * Para o usuário ler, num aviso (medição de 18/12/2026: "02:00 (UTC-03:00)" dentro de outro parêntese, e a data repetida
 * em cada hora). Com a preposição: "às 02:00" no mesmo dia de `referencia`, "em 17/12 às 23:40" em outro dia do mesmo
 * ano, "em 31/12/2025 às 23:40" em outro ano. Sem o fuso: quem escreve o aviso o diz uma vez (`fusoLocal`).
 */
export function quandoParaOUsuario(d: Date, referencia: Date): string {
    // Code-review (18/12/2026): o aviso diz o fuso de `referencia` uma vez; uma hora em outro deslocamento (horário de verão
    // trocou entre as duas) leva o próprio, senão ficaria dita no fuso errado.
    const hora = `${p(d.getHours())}:${p(d.getMinutes())}${fusoLocal(d) !== fusoLocal(referencia) ? ` (${fusoLocal(d)})` : ''}`;
    const mesmoDia = d.getFullYear() === referencia.getFullYear() && d.getMonth() === referencia.getMonth() && d.getDate() === referencia.getDate();
    if (mesmoDia) return `às ${hora}`;
    const data = d.getFullYear() === referencia.getFullYear() ? `${p(d.getDate())}/${p(d.getMonth() + 1)}` : `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
    return `em ${data} às ${hora}`;
}

const DIAS_DA_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

/** Linha de contexto para o planejador: o instante atual, com dia da semana, data ISO e fuso. */
export function agoraParaOPlanejador(d: Date = new Date()): string {
    const iso = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    return `Agora (relógio desta máquina): ${DIAS_DA_SEMANA[d.getDay()]}, ${horaLocalComFuso(d)} — data ${iso}, hora local. ` +
        `Use este instante para resolver "hoje", "amanhã", "daqui a 2 horas" e dias da semana; não é preciso comando para obtê-lo.`;
}
