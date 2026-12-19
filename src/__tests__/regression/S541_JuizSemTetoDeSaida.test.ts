/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S541 (18/12/2026)
 * ADR-027, revisão 2: chamada que trabalha não tem teto de saída. O juiz não manda mais o orçamento medido como
 * `num_predict` / `max_tokens`; o orçamento só dá o prazo da fatia. O único teto que fica em `src/` é o da sonda de
 * velocidade (128 tokens, resposta descartada).
 *
 * ORIGEM: VPS, 18/12/2026, objetivo da Selic. O juiz final (`conclusao_do_objetivo`, glm-5.3:cloud) foi cortado duas vezes
 * com `done_reason="length"` — 22.511 tokens gerados, nenhum de conteúdo — e a refação sem streaming também não deu
 * veredito. Sem veredito o objetivo replanejou e refez um trabalho que estava pronto.
 *
 * REGRESSÃO SE: o juiz voltar a mandar teto de saída (no ValidationEngine ou por um padrão no caminho até o Ollama); o
 * orçamento medido deixar de estender o prazo da fatia; ou um ponto novo de `src/` passar a mandar teto de saída sem
 * entrar, revisto, no recenseamento abaixo.
 *
 * Execução: npx ts-node src/__tests__/regression/S541_JuizSemTetoDeSaida.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { PerfilDoJuiz } from '../../validation/perfilDoJuiz';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { ProviderFactory } from '../../core/ProviderFactory';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const quieto = async <T>(fn: () => Promise<T>): Promise<T> => {
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (): boolean => true;
    try { return await fn(); } finally { process.stdout.write = orig; }
};
const VEREDITO = JSON.stringify({ estado: 'aprovado', itens: [{ item: 'x', confere: 'sim' }], tipo_de_falha: 'none' });
/** O orçamento medido do caso real: 22.511 tokens (o teto em que o juiz foi cortado). */
const MEDIDO = { modelo: 'glm-5.3:cloud', tokens: 22511, prazoMs: 240_000, amostras: 9, geracao: 120 };

/** Ollama falso: guarda o corpo de cada /api/chat e responde o veredito (por streaming ou não). */
function ollamaFalso(corpos: Array<Record<string, any>>): typeof fetch {
    return (async (url: string, init?: { body?: string }) => {
        if (!String(url).endsWith('/api/chat')) return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
        const body = JSON.parse(String(init?.body ?? '{}'));
        corpos.push(body);
        if (body.stream === false) {
            return { ok: true, status: 200, json: async () => ({ message: { content: VEREDITO }, done: true, done_reason: 'stop', eval_count: 30 }) } as unknown as Response;
        }
        const linhas = [{ message: { content: VEREDITO } }, { done: true, done_reason: 'stop', eval_count: 30 }];
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const l of linhas) controller.enqueue(new TextEncoder().encode(JSON.stringify(l) + '\n'));
                controller.close();
            },
        });
        return { ok: true, status: 200, body: stream } as unknown as Response;
    }) as unknown as typeof fetch;
}

async function main(): Promise<void> {
    const registro = criarRegistroPadrao();
    const tipo = 'conclusao_do_objetivo';
    const entradas = Object.fromEntries((registro.obter(tipo)?.entradas ?? []).filter(e => e.obrigatoria).map(e => [e.nome, 'conteúdo']));

    console.log('\n=== S541-1 — juiz com orçamento medido: nenhum modo recebe teto de saída; o orçamento estende o prazo ===');
    {
        const chamadas: Array<{ modo: string; limite: unknown; fatia: number; temLimite: boolean }> = [];
        const fabrica = {
            getBudgetAuxiliar: () => ({ timeoutMs: 1000, origem: 'padrao', latenciaTipicaMs: null }),
            orcamentoPeloTrabalho: () => MEDIDO,
            chatWithFallback: async (_m: unknown, _t: unknown, _p: unknown, fatia: number, _s: unknown, _mod: unknown, opts: any) => {
                chamadas.push({ modo: opts.raciocinio, limite: opts.limiteDeSaidaTokens, fatia: opts.prazoDaVezMs ?? fatia, temLimite: 'limiteDeSaidaTokens' in opts });
                // O primeiro modo não dá veredito: o segundo também é exercitado.
                return chamadas.length === 1 ? { status: 'success', content: 'sem estrutura', attempts: [] } : { status: 'success', content: VEREDITO, attempts: [] };
            },
        } as any;
        const r = await quieto(() => new ValidationEngine(fabrica, registro, () => 'glm-5.3:cloud', new PerfilDoJuiz()).validar(tipo, entradas));
        assert(chamadas.length === 2 && r.semVeredito === false, `os dois modos tentados e veredito no segundo (${chamadas.map(c => c.modo).join(', ')})`, { chamadas, desfecho: r.desfecho });
        assert(chamadas.every(c => c.limite === undefined && !c.temLimite), 'nenhuma chamada do juiz leva limiteDeSaidaTokens (antes: 22511, o orçamento medido)', chamadas);
        assert(chamadas[0].fatia >= MEDIDO.prazoMs * 0.99, `o orçamento medido continua estendendo o prazo da fatia (${chamadas[0].fatia} ms ≥ 240 s)`, chamadas[0]);
    }

    console.log('\n=== S541-2 — caminho real até o Ollama: o corpo do pedido do juiz não tem num_predict ===');
    {
        const corpos: Array<Record<string, any>> = [];
        const original = global.fetch;
        global.fetch = ollamaFalso(corpos);
        try {
            const pf = new ProviderFactory({ defaultProvider: 'ollama', ollamaUrl: 'http://fake-ollama.invalid', ollamaModel: 'juiz-que-pensa' } as any);
            (pf as any).orcamentoPeloTrabalho = () => MEDIDO;
            const perfil = new PerfilDoJuiz();
            perfil.definirResolvedorDeCapacidades(async () => ({ raciocinio: false }));
            const r = await quieto(() => new ValidationEngine(pf, registro, () => 'juiz-que-pensa', perfil).validar(tipo, entradas));
            assert(r.semVeredito === false && corpos.length >= 1, `veredito pelo ProviderFactory real (${corpos.length} pedido(s) ao Ollama)`, r.desfecho);
            assert(corpos.every(b => b.options && !('num_predict' in b.options)), 'nenhum pedido do juiz ao Ollama leva num_predict', corpos.map(b => b.options));
            assert(corpos.every(b => typeof b.options?.num_ctx === 'number'), 'a janela de contexto (num_ctx) continua indo: é o limite de tamanho que sobra', corpos.map(b => b.options));

            // Controle: a fiação do teto continua viva para a sonda — o teste acima não passa por o Ollama ignorar o campo.
            corpos.length = 0;
            await quieto(() => pf.chatWithFallback([{ role: 'user', content: 'Responda apenas: ok' }], undefined, 'ollama', 300_000, undefined, 'juiz-que-pensa',
                { diag: { component: 'MedicaoDeVelocidade', role: 'sonda' }, limiteDeSaidaTokens: 128 }));
            assert(corpos.length >= 1 && corpos[0].options?.num_predict === 128, 'controle: com limiteDeSaidaTokens (a sonda), num_predict chega ao Ollama', corpos.map(b => b.options));
        } finally {
            global.fetch = original;
        }
    }

    console.log('\n=== S541-3 — recenseamento: quem manda teto de saída em src/ (fora de testes) ===');
    {
        const raiz = path.join(process.cwd(), 'src');
        const arquivos: string[] = [];
        const andar = (d: string): void => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) { if (e.name !== '__tests__') andar(p); } else if (/\.(ts|js)$/.test(e.name)) arquivos.push(p);
            }
        };
        andar(raiz);
        // Cada ocorrência que passa um VALOR (não a declaração do tipo) precisa estar aqui, com o porquê.
        const permitidos: Array<{ arquivo: string; trecho: RegExp; porque: string }> = [
            { arquivo: 'core/ProviderFactory.ts', trecho: /limiteDeSaidaTokens: opts\?\.limiteDeSaidaTokens/, porque: 'repasse de quem chamou a cada tentativa' },
            { arquivo: 'core/ProviderFactory.ts', trecho: /MedicaoDeVelocidade.*limiteDeSaidaTokens: 128/, porque: 'sonda de velocidade: resposta descartada (ADR-027, revisão 2)' },
            { arquivo: 'core/OllamaProvider.ts', trecho: /num_predict: Math\.round\(limiteDeSaida\)/, porque: 'fiação: só com limite recebido' },
            { arquivo: 'core/OpenAIProvider.ts', trecho: /max_tokens: Math\.round\(options\.limiteDeSaidaTokens\)/, porque: 'fiação: só com limite recebido' },
            { arquivo: 'core/AnthropicProvider.ts', trecho: /max_tokens: await tetoDeSaidaDoModelo\(/, porque: 'a API exige; é o teto do PRÓPRIO modelo (Models API), não um orçamento' },
            { arquivo: 'loop/ModelProfileRegistry.ts', trecho: /num_predict: 10 \}/, porque: 'classificador legado sem ProviderFactory, registrado fora do escopo na ADR-027, revisão 2' },
        ];
        const achados: string[] = [];
        for (const a of arquivos) {
            const rel = path.relative(raiz, a).split(path.sep).join('/');
            fs.readFileSync(a, 'utf-8').split(/\r?\n/).forEach((linha, i) => {
                if (/^\s*(\/\/|\*|\/\*)/.test(linha)) return;   // comentário
                const passaValor = /limiteDeSaidaTokens\s*:(?!\s*number)/.test(linha) || /(?<![.\w])num_predict\s*:/.test(linha) || /(?<![.\w])max_tokens\s*:/.test(linha);
                if (!passaValor) return;
                if (permitidos.some(p => p.arquivo === rel && p.trecho.test(linha))) return;
                achados.push(`${rel}:${i + 1}: ${linha.trim().slice(0, 140)}`);
            });
        }
        assert(achados.length === 0, `nenhum teto de saída fora dos ${permitidos.length} pontos revistos (juiz, agente e planejador só param por silêncio)`, achados);
        const motor = fs.readFileSync(path.join(raiz, 'validation', 'ValidationEngine.ts'), 'utf-8');
        assert(!/limiteDeSaidaTokens/.test(motor.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n')), 'o ValidationEngine não cita limiteDeSaidaTokens fora de comentário');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S541 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error('S541 erro inesperado:', err); process.exit(1); });
