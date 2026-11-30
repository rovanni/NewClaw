/// <reference types="node" />
/**
 * S504 — Na resposta por áudio, o texto escrito leva o link inteiro, e a fala diz só o domínio (ADR-044).
 *
 * BUG REAL (produção VPS, 29/11/2026): o usuário pediu o link de um projeto. O NewClaw achou o endereço certo e
 * respondeu só com `send_audio`, escrevendo o texto para a fala: "O endereço é: github.com, barra, opensetlabs, barra,
 * openset-llm." Esse mesmo texto é o `output` da ferramenta, que vira a mensagem escrita do turno. O Telegram transformou
 * em link só o "github.com", e o usuário respondeu: "Passou somente http://github.com".
 *
 * Regra (ADR-044, padrão do OpenClaw, do Hermes e do `frases.py` do harness de voz): o `text` é o texto escrito, e a
 * fala é derivada dele. Este teste passa pela ferramenta inteira (só a síntese e o ffmpeg são trocados) e confere os dois
 * lados: o que volta no `output` e o que chega ao sintetizador.
 *
 * Execução: npx ts-node src/__tests__/regression/S504_RespostaPorAudio_TextoEscritoComLinkInteiro.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SendAudioTool, textoParaFala } from '../../tools/send_audio';
import type { MessageBus } from '../../channels/MessageBus';

let failures = 0;
function check(ok: boolean, label: string, detail = '') {
    if (ok) {
        console.log(`  OK   ${label}`);
    } else {
        failures++;
        console.error(`  FALHOU: ${label}${detail ? ' → ' + detail : ''}`);
    }
}

const URL_DO_CASO = 'https://github.com/opensetlabs/openset-llm';
const ESCRITO = `Achei o projeto original: ${URL_DO_CASO}. Ele roda modelos de linguagem só no processador.`;
const FALA_ESPERADA = 'Achei o projeto original: github.com. Ele roda modelos de linguagem só no processador.';

/** Troca a síntese e o ffmpeg da ferramenta; guarda o texto que iria ao sintetizador. */
function ferramentaComSinteseFalsa() {
    const enviados: Buffer[] = [];
    const bus = { async sendVoice(_c: string, _id: string, buffer: Buffer) { enviados.push(buffer); } } as unknown as MessageBus;
    const tool = new SendAudioTool(bus);
    tool.setContext('chat-s504', 'telegram');
    const falado: string[] = [];
    const interna = tool as unknown as {
        generateAudio: (text: string, voice: string, dir: string, ts: number) => Promise<{ file: string; fatos: string[] }>;
        runCommand: (cmd: string, args: string[], timeout: number) => Promise<{ stdout: string; stderr: string }>;
    };
    interna.generateAudio = async (text, _voice, dir, ts) => {
        falado.push(text);
        const file = path.join(dir, `tts_${ts}.wav`);
        fs.writeFileSync(file, 'wav-falso');
        return { file, fatos: [] };
    };
    interna.runCommand = async (_cmd, args) => {
        fs.writeFileSync(args[args.length - 1], 'ogg-falso');
        return { stdout: '', stderr: '' };
    };
    return { tool, falado, enviados };
}

async function main() {
    console.log('S504 — Resposta por áudio: texto escrito com link inteiro, fala com o domínio\n');

    const audioDir = fs.mkdtempSync(path.join(os.tmpdir(), 's504-'));
    const audioDirAntes = process.env.AUDIO_DIR;
    process.env.AUDIO_DIR = audioDir;
    try {
        // ── 1. A ferramenta inteira, no caso real ──────────────────────────────────
        {
            const { tool, falado, enviados } = ferramentaComSinteseFalsa();
            const result = await tool.execute({ text: ESCRITO });

            check(result.success === true, 'envio com sucesso', JSON.stringify(result));
            check(enviados.length === 1, 'uma nota de voz enviada ao canal', String(enviados.length));
            check(result.output === ESCRITO, 'o output (a mensagem escrita) é o texto recebido, sem mudança', result.output);
            // Comparação por palavra inteira, não por substring (CodeQL js/incomplete-url-substring-sanitization).
            check(result.output.split(/\s+/).includes(`${URL_DO_CASO}.`), 'o texto escrito leva a URL inteira', result.output);
            check(falado.length === 1, 'a síntese foi chamada uma vez', String(falado.length));
            const fala = falado[0] ?? '';
            check(fala === FALA_ESPERADA, 'a fala diz só o domínio, mantém o ponto final, e o resto do texto não muda', fala);
        }

        // ── 2. Forma do texto falado ───────────────────────────────────────────────
        {
            const casos: Array<[string, string, string]> = [
                ['link Markdown vira o rótulo', 'Veja [o repositório](https://github.com/a/b) agora', 'Veja o repositório agora'],
                ['www sem esquema vira o domínio', 'Acesse www.exemplo.com.br/pagina?x=1, por favor', 'Acesse exemplo.com.br, por favor'],
                ['http com porta fica só com o host', 'Painel em http://localhost:3090/config!', 'Painel em localhost!'],
                ['texto sem URL não muda', 'Sem link aqui.', 'Sem link aqui.'],
                ['URL com parênteses no caminho vira só o domínio', 'Veja https://pt.wikipedia.org/wiki/Foo_(bar).', 'Veja pt.wikipedia.org.'],
                ['link Markdown com parênteses na URL vira o rótulo', 'Leia [o artigo](https://pt.wikipedia.org/wiki/Foo_(bar)) hoje', 'Leia o artigo hoje'],
                ['o ")" de uma frase entre parênteses fica', '(fonte: https://github.com/a/b)', '(fonte: github.com)'],
                ['a limpeza que já existia continua', 'Subiu 5% em **BTC**', 'Subiu 5 por cento em Bitcoin'],
            ];
            for (const [rotulo, entrada, esperado] of casos) {
                const saida = textoParaFala(entrada);
                check(saida === esperado, rotulo, `"${saida}" ≠ "${esperado}"`);
            }
        }

        // ── 3. `text` que não é texto falha de forma controlada (achado do code-review) ─
        {
            const { tool, falado } = ferramentaComSinteseFalsa();
            let lancou = false;
            let result: Awaited<ReturnType<SendAudioTool['execute']>> | undefined;
            try { result = await tool.execute({ text: 123 as unknown as string }); } catch { lancou = true; }
            check(!lancou, 'text numérico não lança exceção');
            check(result?.success === false && !!result?.error, 'text numérico devolve success:false com erro', JSON.stringify(result));
            check(falado.length === 0, 'nada vai ao sintetizador', String(falado.length));
        }

        // ── 4. A descrição avisa o modelo que o texto aparece escrito ───────────────
        {
            const { tool } = ferramentaComSinteseFalsa();
            check(/ESCRITO na conversa/.test(tool.description), 'a descrição diz que o texto aparece escrito', tool.description);
            check(/links completos/.test(tool.description), 'a descrição pede links completos', tool.description);
        }
    } finally {
        if (audioDirAntes === undefined) delete process.env.AUDIO_DIR; else process.env.AUDIO_DIR = audioDirAntes;
        fs.rmSync(audioDir, { recursive: true, force: true });
    }

    console.log(failures === 0 ? '\n✅ S504 passou' : `\n❌ S504: ${failures} falha(s)`);
    process.exitCode = failures === 0 ? 0 : 1;
}

main();
