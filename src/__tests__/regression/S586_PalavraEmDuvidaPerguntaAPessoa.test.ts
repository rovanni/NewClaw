/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S586 (27/12/2026, ADR-019)
 *
 * ORIGEM: depois de uma fala do assistente que citava senha, "Obrigada", "Continue" e "Perfeito" iam ao cofre como senha, e a
 * conversa perdia a resposta. "Flamengo", com o mesmo formato, pode ser a senha pedida. O texto não decide: a pessoa responde.
 *
 * REGRESSÃO SE: uma palavra só de letras for ao cofre, ao turno ou ao log antes da resposta; o "sim" não guardar, ou guardar em
 * claro; o "não" perder a mensagem; outra mensagem no lugar da resposta sumir ou levar a palavra junto; ou uma senha com número
 * ou símbolo passar a depender da pergunta.
 *
 * Execução: npx ts-node src/__tests__/regression/S586_PalavraEmDuvidaPerguntaAPessoa.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s586-'));
process.env.LOG_FILE = path.join(PASTA, 'auditoria.log');
process.env.LOG_LEVEL = 'debug';
process.env.APP_LANG = 'pt-BR';
const cwd = process.cwd();
process.chdir(PASTA);

import { MessageBus, MENSAGEM_JA_GRAVADA } from '../../channels/MessageBus';
import { avisoDePalavraDescartada, perguntaSobreAPalavra } from '../../shared/segredos';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const PEDIU = 'Qual é a senha do servidor?';
const CITOU = 'A senha já está guardada. Posso seguir?';
const PERGUNTA = perguntaSobreAPalavra();
const cofre = (): string => fs.readFileSync(path.join(PASTA, '.env'), 'utf-8');

interface Conversa { diz: (texto: string, extra?: object) => Promise<void>; fala: string | null; noTurno: string[]; contextos: unknown[]; respostas: Array<{ texto: string; ctx: unknown }>; comandos: string[]; falhaAoEnviar: boolean }

function conversa(fala: string | null): Conversa {
    fs.writeFileSync(path.join(PASTA, '.env'), '');
    for (const k of Object.keys(process.env)) if (k.startsWith('SEGREDO_')) delete process.env[k];
    const c = { fala, noTurno: [], contextos: [], respostas: [], comandos: [], falhaAoEnviar: false } as unknown as Conversa;
    const bus = new MessageBus({} as never, { ultimaFalaDoAssistente: () => c.fala } as never);
    const interno = bus as unknown as { adapters: Map<string, unknown>; conversationQueues: unknown; processMessageCore: unknown };
    interno.adapters.set('web', { channelType: 'web', send: async (r: { text: string }, ctx: unknown) => {
        if (c.falhaAoEnviar) throw new Error('sem rede');
        c.respostas.push({ texto: r.text, ctx });
    } });
    bus.registerPriorityCommand('/cancelar', async (m) => { c.comandos.push(m.text); return 'cancelado'; });
    interno.processMessageCore = async (m: { text: string; rawContext: unknown }) => { c.noTurno.push(m.text); c.contextos.push(m.rawContext); };
    let n = 0;
    c.diz = async (texto, extra = {}) => {
        n++;
        await bus.processMessage({ channel: 'web', userId: 'u', text: texto, type: 'text', messageId: `m${n}`, rawContext: `ctx${n}`, ...extra } as never);
        await new Promise(r => setTimeout(r, 5));
    };
    return c;
}

async function main(): Promise<void> {
    console.log('\n=== S586 — na dúvida, a pessoa diz se é senha ===\n');
    const saida: string[] = [];
    const escrever = process.stdout.write.bind(process.stdout);
    const capturar = (): void => { process.stdout.write = ((t: string) => { saida.push(String(t)); return true; }) as never; };
    const soltar = (): void => { process.stdout.write = escrever as never; };

    for (const fala of [PEDIU, CITOU]) for (const palavra of ['Obrigada', 'Continue!', 'Flamengo']) {
        const c = conversa(fala);
        saida.length = 0; capturar(); await c.diz(palavra); soltar();
        assert(c.respostas.length === 1 && c.respostas[0].texto === PERGUNTA && c.noTurno.length === 0 && cofre() === '', `"${palavra}" depois de "${fala.slice(0, 12)}…": só a pergunta`, c);
        assert(!saida.join('').includes(palavra.replace('!', '')), '   e nada no log', saida);
    }
    assert(!PERGUNTA.includes('Flamengo'), 'a pergunta não repete a palavra');

    {
        const c = conversa(PEDIU);
        saida.length = 0; capturar(); await c.diz('Flamengo'); c.fala = null; await c.diz('Sim.'); soltar();
        assert(cofre().includes('Flamengo') && c.noTurno[0] === '<SEGREDO:senha_1>', '"Sim." guarda e o turno leva só o marcador, mesmo passada a janela da fala anterior', { c, cofre: cofre() });
        assert(c.contextos[0] === 'ctx2' && c.respostas[1]?.texto.includes('senha_1') && c.respostas[1].ctx === 'ctx2', 'a resposta sai pelo contexto da última mensagem', c);
        assert(!saida.join('').includes('Flamengo'), 'e a senha não aparece no log', saida);
    }
    for (const nao of ['não', 'Nao', 'No', 'Não, obrigada']) {
        const c = conversa(CITOU);
        await c.diz('Obrigada'); await c.diz(nao);
        assert(c.noTurno.join('|') === 'Obrigada' && cofre() === '' && c.respostas.length === 1, `"${nao}": a palavra segue como conversa`, c);
        await c.diz('sim');
        assert(c.noTurno[1] === 'sim', '   e o "sim" seguinte já é outra conversa', c);
    }
    {
        const c = conversa(PEDIU);
        await c.diz('Flamengo'); await c.diz('que horas são?');
        assert(c.noTurno.join('|') === 'que horas são?' && cofre() === '' && c.respostas[1]?.texto === avisoDePalavraDescartada(), 'outra mensagem segue sozinha, e a pessoa sabe que a palavra não foi usada', c);
    }
    {
        const c = conversa(PEDIU);
        await c.diz('Flamengo'); await c.diz('não, é Xk9#mP2vL7');
        assert(cofre().includes('Xk9#mP2vL7') && !c.noTurno.join('').includes('Xk9'), 'a senha certa na resposta vai ao cofre', c);
    }
    {
        const c = conversa(PEDIU);
        await c.diz('Flamengo'); await c.diz('/cancelar');
        assert(c.comandos.length === 1 && c.noTurno.length === 0 && cofre() === '', '/cancelar cancela', c);
    }
    {
        const c = conversa(PEDIU);
        await c.diz('Flamengo'); await c.diz('Palmeiras');
        assert(c.respostas[2]?.texto === PERGUNTA && c.noTurno.length === 0, 'outra palavra em dúvida: outra pergunta', c);
        await c.diz('sim');
        assert(cofre().includes('Palmeiras') && !cofre().includes('Flamengo'), '   e o "sim" vale para a última', cofre());
    }
    {
        const c = conversa(PEDIU);
        c.falhaAoEnviar = true; await c.diz('Flamengo'); c.falhaAoEnviar = false; await c.diz('sim');
        assert(cofre() === '' && c.noTurno.join('|') === 'sim', 'pergunta que não chegou não espera resposta', c);
        await c.diz('Flamengo', { messageId: 'm1' });
        assert(c.respostas[0]?.texto === PERGUNTA, '   e a mesma mensagem reentregue pelo canal é atendida', c);
    }

    console.log('\nO que não muda');
    {
        const c = conversa(PEDIU);
        await c.diz('Xk9#mP2vL7');
        assert(cofre().includes('Xk9#mP2vL7') && !c.respostas.some(r => r.texto === PERGUNTA), 'com número ou símbolo vai direto ao cofre', c);
    }
    for (const [fala, texto] of [[PEDIU, 'Confirmo'], [PEDIU, 'pode prosseguir'], ['Terminei o resumo.', 'Obrigada'], [null, 'Flamengo']] as Array<[string | null, string]>) {
        const c = conversa(fala);
        await c.diz(texto);
        assert(c.noTurno[0] === texto && c.respostas.length === 0 && cofre() === '', `"${texto}" depois de ${fala ? `"${fala.slice(0, 12)}…"` : 'nada'}: conversa`, c);
    }
    {
        const c = conversa(PEDIU);
        await c.diz('Obrigada', { metadata: { [MENSAGEM_JA_GRAVADA]: true } });
        assert(c.noTurno[0] === 'Obrigada' && c.respostas.length === 0 && cofre() === '', 'o que o sistema reenvia não gera pergunta', c);
    }

    console.log(`\nS586 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.chdir(cwd);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
