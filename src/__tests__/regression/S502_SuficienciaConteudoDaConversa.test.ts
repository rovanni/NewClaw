/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S502 (29/11/2026)
 *
 * Produção Windows, 29/11/2026 09:25: "Memorize isso!" logo depois de uma resposta virou "O que exatamente você quer
 * que eu memorize?". O juiz `suficiencia_do_pedido` recebeu a resposta anterior inteira na conversa, mas listou "o
 * conteúdo a memorizar" como dado faltante do usuário e se recusou a resolver o "isso" ("a regra manda não deduzir").
 * Mesmo padrão na VPS (21/11, "Consegue salvar a transição?") e no Windows (20/11, "Atualmente só essas duas mesmo").
 *
 * Nos assistentes atuais (ChatGPT `save_memories`, LangMem `manage_memory`, Mem0) quem redige a memória é o agente, a
 * partir da conversa; perguntar só quando sobra mais de uma candidata, citando as candidatas (Clarify When Necessary,
 * 2023; When to Ask, When to Answer, 2026).
 *
 * S502-1 — o checklist do juiz diz que conteúdo redigido a partir da conversa não é dado faltante e que referência à
 *          conversa se resolve por ela; pergunta só com duas ou mais candidatas, citando-as.
 * S502-2 — com o motor real e um modelo falso: "conteúdo a memorizar" resolvido com trecho LITERAL da conversa passa
 *          pela pré-verificação da citação e vira `seguir`, com o pedido completo.
 */

import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { descritorSuficienciaDoPedido, TIPO_SUFICIENCIA_DO_PEDIDO, type DecisaoDeSuficiencia } from '../../validation/tipos/suficienciaDoPedido';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

// O caso real, encurtado: a última resposta do assistente antes de "Memorize isso!".
const CONVERSA = [
    'Usuário: o que da para utilizar se API do CoinGecko bloquear?',
    'Assistente: Boa notícia: já testei alternativas agora e três funcionaram na hora, sem chave de API. A melhor é a DefiLlama, que agrega preços de várias fontes. Depois vem a Binance, com cotação direta de exchange. E a OKX resolveu justamente o ponto cego do Pi. Se quiser, eu monto esse fallback automático na rotina da watchlist.',
].join('\n');

function motorCom(resposta: object): ValidationEngine {
    const pf = {
        getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
        chatWithFallback: async () => ({ status: 'success', content: JSON.stringify(resposta), attempts: [] }),
    } as any;
    return new ValidationEngine(pf, criarRegistroPadrao(), () => undefined);
}

async function main(): Promise<void> {
    console.log('\n=== S502-1 — checklist: conteúdo da conversa não é dado faltante; referência resolve pela conversa ===');
    {
        const motor = new ValidationEngine({} as any, criarRegistroPadrao());
        const p = motor.montarPrompt(descritorSuficienciaDoPedido as never, { pedido: 'Memorize isso!', conversa: CONVERSA });
        assert(/o que memorizar, salvar, anotar, resumir, traduzir, reenviar ou transformar — NÃO é dado faltante do usuário/.test(p),
            'conteúdo que o assistente redige a partir da conversa não é dado faltante');
        assert(/têm como objeto o que está escrito na conversa recente; só liste esse conteúdo como item se a conversa recente não tiver nada/.test(p),
            '"memorize/salva/guarda/anota" têm como objeto a conversa recente; só é item com a conversa vazia');
        assert(/Referência à conversa \("isso", "essas duas", "o que você disse", "a resposta anterior"\) se resolve pelo que está escrito na conversa recente: confere="sim"/.test(p),
            'referência à conversa resolve pela conversa (confere="sim" com o trecho)');
        assert(/Partes de uma mesma mensagem não são candidatas diferentes/.test(p),
            'partes de uma mesma resposta não viram candidatas concorrentes (o caso real de 29/11)');
        assert(/Só marque confere="nao" quando houver DUAS OU MAIS candidatas diferentes[^.]*; nesse caso a pergunta ao usuário cita as candidatas/.test(p),
            'pergunta só com duas ou mais candidatas, e cita as candidatas');
        assert(/NUNCA deduza|Nunca deduza um valor que não está escrito/.test(p), 'a regra de não deduzir valor não escrito continua');
    }

    console.log('\n=== S502-2 — trecho literal da conversa passa pela pré-verificação e vira seguir ===');
    {
        const motor = motorCom({
            estado: 'aprovado',
            itens: [{ item: 'Conteúdo a memorizar', confere: 'sim', evidencia: 'alternativas ao CoinGecko', trecho: 'A melhor é a DefiLlama, que agrega preços de várias fontes' }],
            confianca: 0.9, motivo: 'o objeto é a última resposta do assistente',
            pergunta_ao_usuario: '',
            pedido_completo: 'Memorizar as alternativas ao CoinGecko: DefiLlama, Binance e OKX.',
        });
        const d = (await motor.validar<DecisaoDeSuficiencia>(TIPO_SUFICIENCIA_DO_PEDIDO, { pedido: 'Memorize isso!', conversa: CONVERSA })).adaptado;
        assert(d.acao === 'seguir', 'trecho existente na conversa → seguir', d);
        assert(d.pedidoCompleto === 'Memorizar as alternativas ao CoinGecko: DefiLlama, Binance e OKX.', 'o pedido completo vira o objetivo', d);

        const inventado = motorCom({
            estado: 'aprovado',
            itens: [{ item: 'Conteúdo a memorizar', confere: 'sim', evidencia: 'x', trecho: 'CoinMarketCap é a melhor alternativa gratuita' }],
            confianca: 0.9, motivo: 'x', pergunta_ao_usuario: 'O que memorizar?', pedido_completo: 'x',
        });
        const d2 = (await inventado.validar<DecisaoDeSuficiencia>(TIPO_SUFICIENCIA_DO_PEDIDO, { pedido: 'Memorize isso!', conversa: CONVERSA })).adaptado;
        assert(d2.acao === 'perguntar', 'trecho que não está na conversa continua virando pergunta (a citação é conferida)', d2);
    }

    console.log(`\nS502 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exitCode = failed > 0 ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
