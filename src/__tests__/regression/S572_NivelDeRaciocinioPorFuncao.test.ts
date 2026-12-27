/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S572 (ADR-062)
 * O nível de raciocínio escolhido no painel chega à chamada certa, e só a ela.
 *
 * ORIGEM (medição de 24–26/12/2026): o NewClaw só sabia usar o padrão do modelo ou pedir "desligado". Num modelo que não desliga, o
 * Ollama usava o menor nível e o registro dizia "desligado"; e, depois de três falhas seguidas, a ordem dos modos do juiz invertia.
 *
 * REGRESSÃO SE: sem escolha o corpo da chamada mudar; o nível de uma função aparecer na chamada de outra; um nível valer para outro
 * modelo ou for enviado sem o servidor o declarar; a segunda tentativa do juiz for registrada como "desligado" num modelo que não
 * desliga; o histórico tirar do nível escolhido o primeiro lugar; o medidor misturar níveis; ou a escolha não for gravada no .env.
 *
 * Execução: npx ts-node src/__tests__/regression/S572_NivelDeRaciocinioPorFuncao.test.ts
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ProviderFactory } from '../../core/ProviderFactory';
import { OllamaProvider, lerNiveisDeclarados } from '../../core/OllamaProvider';
import { FUNCOES_COM_NIVEL, VARIAVEL_DO_NIVEL, chaveDoNivel, lerNivelEscolhido, niveisDoAmbiente, type CallTelemetry, type LLMMessage } from '../../core/providerTypes';
import { MedidorDeTrabalho } from '../../core/medidorDeTrabalho';
import { PerfilDoJuiz } from '../../validation/perfilDoJuiz';
import { ValidationEngine } from '../../validation/ValidationEngine';
import { criarRegistroPadrao } from '../../validation/motorPadrao';
import { persistConfigToEnv } from '../../dashboard/routes/config';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const NAO_DESLIGA = 's572-nao-desliga', DESLIGA = 's572-desliga', OUTRO = 's572-outro-com-os-mesmos-niveis', CALADO = 's572-nao-informa', FORA_DO_AR = 's572-sem-resposta';
const FICHAS: Record<string, unknown> = {
    [NAO_DESLIGA]: { thinking: { values: ['low', 'high', 'max'], default: 'max' } },
    [OUTRO]: { thinking: { values: ['low', 'high', 'max'], default: 'max' } },
    [DESLIGA]: { thinking: { values: [false, true], default: true } },
    [CALADO]: {},
};
const VEREDITO = JSON.stringify({ estado: 'aprovado', itens: [{ item: 'x', confere: 'sim' }], tipo_de_falha: 'none' });

interface Corpo { model: string; think?: unknown; stream?: boolean; [k: string]: unknown }
const corpos: Corpo[] = [];
const consultas: string[] = [];
/** Resposta de cada chamada ao /api/chat, na ordem; esgotada, volta o veredito. */
let respostas: string[] = [];
let falharStream = false;

const servidor = http.createServer((req, res) => {
    let dados = '';
    req.on('data', d => { dados += d; });
    req.on('end', () => {
        const corpo = dados ? JSON.parse(dados) as Corpo : { model: '' };
        if (req.url === '/api/tags') {
            res.end(JSON.stringify({ models: [...Object.keys(FICHAS)].map(name => ({ name, capabilities: ['completion', 'thinking'], ...(name === NAO_DESLIGA ? { remote_host: 'https://exemplo.invalid' } : {}) })) }));
        } else if (req.url === '/api/show') {
            consultas.push(corpo.model);
            if (corpo.model === FORA_DO_AR) { req.socket.destroy(); return; }
            res.end(JSON.stringify({ capabilities: ['completion', 'thinking'], ...(FICHAS[corpo.model] as object) }));
        } else if (req.url === '/api/chat') {
            corpos.push(corpo);
            if (corpo.stream !== false && falharStream) { res.statusCode = 500; res.end('{"error":"falha simulada"}'); return; }
            const content = respostas.shift() ?? VEREDITO;
            res.end(JSON.stringify({ model: corpo.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop', eval_count: 5, eval_duration: 1e8, prompt_eval_count: 5, prompt_eval_duration: 1e8 }) + '\n');
        } else { res.statusCode = 404; res.end('{}'); }
    });
});

const MSG: LLMMessage[] = [{ role: 'user', content: 'oi' }];
const pensar = (): unknown => corpos[corpos.length - 1]?.think;

async function main(): Promise<void> {
    await new Promise<void>(r => servidor.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
    const fabrica = (modelo = NAO_DESLIGA) => new ProviderFactory({ ollamaUrl: url, ollamaModel: modelo, defaultProvider: 'ollama' });
    const chamar = async (pf: ProviderFactory, modelo: string, opts: Record<string, unknown> = {}) => {
        const telemetry: CallTelemetry = { attempts: [] };
        const r = await pf.chatWithFallback(MSG, undefined, undefined, undefined, undefined, modelo, { ...opts, telemetry } as never);
        return { r, tele: telemetry.attempts[telemetry.attempts.length - 1] };
    };

    console.log('\n=== S572-1 — o que o servidor declara e o que está guardado ===');
    {
        assert(JSON.stringify(lerNiveisDeclarados({ values: [false, 'high', 'max'], default: 'high' })) === '{"niveis":["false","high","max"],"padrao":"high"}', 'níveis e padrão lidos do servidor');
        for (const ruim of [undefined, null, true, {}, { values: 'high' }, { values: [] }, { values: [{}, 3] }]) assert(lerNiveisDeclarados(ruim) === null, `sem lista de níveis não há nível: ${JSON.stringify(ruim)}`);
        assert(JSON.stringify(lerNivelEscolhido('high@modelo:tag@x')) === '{"nivel":"high","modelo":"modelo:tag@x"}', 'nível e modelo separados na primeira arroba');
        for (const ruim of ['', 'high', '@modelo', 'high@', ' @ ', 7, undefined]) assert(lerNivelEscolhido(ruim) === undefined, `escolha incompleta não vale: ${JSON.stringify(ruim)}`);
        const catalogo = await new OllamaProvider(url, '', '').discoverModels({ conferirArquivos: true });
        assert(catalogo.find(m => m.id === NAO_DESLIGA)?.raciocinio?.niveis.join() === 'low,high,max', 'o catálogo traz os níveis, também do modelo de nuvem', catalogo);
        assert(catalogo.find(m => m.id === CALADO)?.raciocinio === undefined, 'servidor que não informa: catálogo sem níveis');
    }

    console.log('\n=== S572-2 — sem escolha, a chamada não muda ===');
    {
        const pf = fabrica();
        const antes = consultas.length;
        await chamar(pf, NAO_DESLIGA);
        const semFuncao = JSON.stringify(corpos[corpos.length - 1]);
        await chamar(pf, NAO_DESLIGA, { funcao: 'plannerModel' });
        assert(JSON.stringify(corpos[corpos.length - 1]) === semFuncao && !('think' in corpos[corpos.length - 1]), 'corpo idêntico ao de antes, sem o campo think', { semFuncao, agora: corpos[corpos.length - 1] });
        assert(consultas.length === antes, 'e nenhuma consulta a mais ao servidor');
    }

    console.log('\n=== S572-3 — o nível vai só na função e no modelo escolhidos, e só se declarado ===');
    {
        const pf = fabrica();
        pf.definirNiveis({ nivel_plannerModel: `high@${NAO_DESLIGA}`, nivel_riskModel: `turbo@${NAO_DESLIGA}`, nivel_light: `high@${CALADO}`, nivel_code: `high@${FORA_DO_AR}`, nivel_chat: `true@${DESLIGA}`, nivel_analysis: `false@${DESLIGA}` });
        const a = await chamar(pf, NAO_DESLIGA, { funcao: 'plannerModel', reasoningIntensive: true });
        assert(pensar() === 'high' && a.tele.raciocinio === 'nivel:high', 'planejador: o nível escolhido vai na chamada e no registro', { think: pensar(), tele: a.tele });
        await chamar(pf, NAO_DESLIGA, { funcao: 'classifierModel' });
        assert(pensar() === undefined, 'outra função com o mesmo modelo: padrão do modelo', pensar());
        await chamar(pf, NAO_DESLIGA);
        assert(pensar() === undefined, 'chamada sem função: padrão do modelo', pensar());
        await chamar(pf, OUTRO, { funcao: 'plannerModel' });
        assert(pensar() === undefined, 'o modelo mudou: o nível não vale para o novo, mesmo que ele tenha um de igual nome', pensar());
        await chamar(pf, NAO_DESLIGA, { funcao: 'riskModel' });
        assert(pensar() === undefined, 'nível que o servidor não declara não é enviado', pensar());
        await chamar(pf, CALADO, { funcao: 'light' });
        assert(pensar() === undefined, 'servidor que não informa níveis: nada é enviado, sem erro', pensar());
        const f = await chamar(pf, FORA_DO_AR, { funcao: 'code' });
        assert(pensar() === undefined && f.r.status === 'success', 'servidor que não respondeu à consulta: a chamada segue no padrão', { think: pensar(), r: f.r });
        await chamar(pf, DESLIGA, { funcao: 'chat' });
        assert(pensar() === true, 'nível "true" vai como booleano', pensar());
        const d = await chamar(pf, DESLIGA, { funcao: 'analysis' });
        assert(pensar() === false && d.tele.raciocinio === 'desligado', 'nível "false" vai como booleano, registrado como desligado', { think: pensar(), tele: d.tele });
        await chamar(pf, NAO_DESLIGA, { funcao: 'plannerModel', raciocinio: 'menor_nivel' });
        assert(pensar() === false, 'quem já pede menos raciocínio vence o nível da função', pensar());
        falharStream = true;
        await chamar(pf, NAO_DESLIGA, { funcao: 'plannerModel' });
        falharStream = false;
        assert(corpos[corpos.length - 1].stream === false && pensar() === 'high', 'a refação sem streaming leva o mesmo nível', corpos[corpos.length - 1]);
        assert(await pf.raciocinioDaFuncao('plannerModel', NAO_DESLIGA, 'outro-provedor') === undefined, 'provedor que não declara níveis: nada é enviado');
        pf.definirNiveis({});
        await chamar(pf, NAO_DESLIGA, { funcao: 'plannerModel' });
        assert(pensar() === undefined, 'escolha apagada no painel: volta ao padrão na chamada seguinte', pensar());
    }

    console.log('\n=== S572-4 — o juiz: dois níveis, sempre o primeiro, e registro verdadeiro ===');
    {
        const pf = fabrica();
        const montar = (pf2: ProviderFactory, perfil = new PerfilDoJuiz()) => new ValidationEngine(pf2, criarRegistroPadrao(), () => NAO_DESLIGA, perfil);
        const ENTRADAS = { pedido: 'p', resposta: 'r' };
        const julgar = async (motor: ValidationEngine, tipo: string, entradas: Record<string, string>, resp: string[] = []) => {
            respostas = [...resp];
            const n = corpos.length;
            const r = await motor.validar(tipo, entradas);
            return { r, think: corpos.slice(n).map(c => c.think) };
        };
        const obrigatorias = Object.fromEntries((criarRegistroPadrao().obter('saida_contra_evidencia')?.entradas ?? []).map(e => [e.nome, 'texto']));

        pf.definirNiveis({ nivel_conferencias: `high@${NAO_DESLIGA}` });
        const conf = await julgar(montar(pf), 'qualidade_da_resposta', ENTRADAS);
        assert(conf.think[0] === 'high', 'demais conferências: usam o nível delas', conf);
        const evid = await julgar(montar(pf), 'saida_contra_evidencia', obrigatorias);
        assert(evid.think.length > 0 && evid.think[0] === undefined, 'resposta contra a evidência: segue no padrão', evid);
        pf.definirNiveis({ nivel_evidencia: `low@${NAO_DESLIGA}` });
        const evid2 = await julgar(montar(pf), 'saida_contra_evidencia', obrigatorias);
        const conf2 = await julgar(montar(pf), 'qualidade_da_resposta', ENTRADAS);
        assert(evid2.think[0] === 'low' && conf2.think[0] === undefined, 'e vice-versa', { evid2, conf2 });

        pf.definirNiveis({ nivel_conferencias: `high@${NAO_DESLIGA}` });
        const azar = new PerfilDoJuiz();
        for (let i = 0; i < 5; i++) azar.registrar(NAO_DESLIGA, 'livre', false, 1);
        const depois = await julgar(montar(pf, azar), 'qualidade_da_resposta', ENTRADAS);
        assert(depois.think.length === 1 && depois.think[0] === 'high', 'depois de cinco falhas seguidas, o nível escolhido continua sendo o primeiro', depois);
        pf.definirNiveis({ nivel_conferencias: `max@${NAO_DESLIGA}` });
        const depoisNoPadrao = await julgar(montar(pf, azar), 'qualidade_da_resposta', ENTRADAS);
        assert(depoisNoPadrao.think.join() === 'max', 'também quando o escolhido é o próprio padrão do modelo', depoisNoPadrao);
        pf.definirNiveis({});
        const outro = new PerfilDoJuiz();
        for (let i = 0; i < 6; i++) outro.registrar(NAO_DESLIGA, 'livre', true, 1);
        pf.definirNiveis({ nivel_conferencias: `low@${NAO_DESLIGA}` });
        for (let i = 0; i < 8; i++) await julgar(montar(pf, outro), 'qualidade_da_resposta', ENTRADAS, ['sem estrutura']);
        const vizinho = await julgar(montar(pf, outro), 'saida_contra_evidencia', obrigatorias);
        assert(vizinho.think[0] === undefined, 'falhas do nível das demais conferências não mudam a conferência contra a evidência', vizinho);
        pf.definirNiveis({});
        const semEscolha = await julgar(montar(pf, azar), 'qualidade_da_resposta', ENTRADAS);
        assert(semEscolha.think[0] === false, 'sem escolha, o aprendizado do juiz continua valendo', semEscolha);

        assert(await pf.pedidoSemRaciocinio(NAO_DESLIGA) === 'menor_nivel' && await pf.pedidoSemRaciocinio() === 'menor_nivel', 'modelo que não desliga: "menor nível", também quando o juiz usa o modelo padrão');
        assert(await pf.pedidoSemRaciocinio(DESLIGA) === 'desligado' && await pf.pedidoSemRaciocinio(CALADO) === 'desligado', 'modelo que desliga, ou sem informação: "desligado"');

        const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's572-'));
        const anterior = process.cwd();
        process.chdir(pasta);
        try {
            const visto: string[] = [];
            const original = pf.chatWithFallback.bind(pf);
            (pf as unknown as { chatWithFallback: unknown }).chatWithFallback = async (...args: Parameters<typeof original>) => {
                const r = await original(...args);
                visto.push(String(args[6]?.telemetry?.attempts.at(-1)?.raciocinio));
                return r;
            };
            pf.definirNiveis({ nivel_conferencias: `high@${NAO_DESLIGA}` });
            const duas = await julgar(montar(pf), 'qualidade_da_resposta', ENTRADAS, ['texto sem estrutura']);
            assert(duas.think.join() === 'high,' && visto.join() === 'nivel:high,livre', 'a segunda tentativa vai no padrão do modelo: o menor nível podia ser o que acabou de falhar', { duas, visto });
            assert(!duas.r.semVeredito, 'e ela dá o veredito');
            visto.length = 0;
            pf.definirNiveis({ nivel_conferencias: `max@${NAO_DESLIGA}` });
            const noPadrao = await julgar(montar(pf), 'qualidade_da_resposta', ENTRADAS, ['texto sem estrutura']);
            assert(noPadrao.think.join() === 'max,false' && visto.join() === 'nivel:max,menor_nivel', 'nível escolhido igual ao padrão: a segunda vai no menor nível, registrada assim, nunca "desligado"', { noPadrao, visto });
            pf.definirNiveis({ nivel_conferencias: `low@${NAO_DESLIGA}` });
            const parado = new PerfilDoJuiz();
            parado.registrarSondagem(NAO_DESLIGA, true, 1000);
            for (let i = 0; i < 2; i++) await julgar(montar(pf, parado), 'qualidade_da_resposta', ENTRADAS, ['sem estrutura', 'sem estrutura']);
            const naTela = parado.desempenho(NAO_DESLIGA);
            assert(naTela?.disjuntorAberto === true && naTela.classe === 'lento' && naTela.amostras === 4, 'a tela do juiz mostra as falhas de um modelo com nível escolhido', naTela);
            assert(parado.desempenho(NAO_DESLIGA.slice(0, -3)) === undefined, 'e não as atribui a outro modelo de nome parecido');
        } finally { process.chdir(anterior); }
    }

    console.log('\n=== S572-5 — o medidor não mistura níveis ===');
    {
        const m = new MedidorDeTrabalho();
        const obs = (modo: string, saida: number, leitura: number) => ({ modelo: 'm', modo, tipo: 't', desfecho: 'concluiu', fonte: 'servidor', tempos: 'servidor', entradaTokens: 5000, saidaTokens: saida, raciocinioTokens: 0, respostaTokens: saida, msGeracao: 1000, msLeitura: 5_000_000 / leitura, msTotal: 2000, });
        for (let i = 0; i < 12; i++) { m.registrar(obs('nivel:low', 100, 1000) as never); m.registrar(obs('nivel:max', 9000, 2000) as never); }
        const baixo = m.orcamento('m', 'nivel:low', 't'), alto = m.orcamento('m', 'nivel:max', 't');
        assert(!!baixo && !!alto && alto.tokens > baixo.tokens * 10, 'cada nível tem o próprio orçamento', { baixo, alto });
        assert(m.orcamento('m', 'padrao', 't') === null, 'e o padrão não herda a medição de um nível');
        assert(m.leiturasMedidas('m').length === 2 && m.leiturasMedidas('outro').length === 0, 'a vigia de silêncio enxerga a velocidade medida em qualquer nível', m.leiturasMedidas('m'));
    }

    console.log('\n=== S572-6 — a escolha é gravada e volta no reinício ===');
    {
        const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's572-env-'));
        const anterior = process.cwd();
        process.chdir(pasta);
        try {
            const modelRouter = Object.fromEntries(FUNCOES_COM_NIVEL.map((f, i) => [chaveDoNivel(f), i % 2 ? '' : `high@modelo-${i}:tag`]));
            const recusados = persistConfigToEnv({ config: { defaultProvider: 'ollama', language: 'pt-BR', maxIterations: 5, memoryWindowSize: 20, telegramAllowedUserIds: [], modelRouter } } as never);
            assert(recusados?.length === 0, 'nenhum valor recusado na gravação', recusados);
            const env = dotenv.parse(fs.readFileSync('.env'));   // o leitor que a partida usa
            const lido = niveisDoAmbiente(env as NodeJS.ProcessEnv);
            const esperado = Object.fromEntries(Object.entries(modelRouter).filter(([, v]) => v));
            assert(JSON.stringify(lido) === JSON.stringify(esperado), 'o que o painel gravou é o que a partida lê', { lido, esperado });
        } finally { process.chdir(anterior); }
        const exemplo = fs.readFileSync(path.join(anterior, '.env.example'), 'utf-8');
        assert(Object.values(VARIAVEL_DO_NIVEL).every(v => new RegExp(`^${v}=$`, 'm').test(exemplo)), 'o .env.example documenta todas as variáveis');
    }

    console.log('\n=== S572-7 — quem chama diz a função ===');
    {
        const ler = (p: string) => fs.readFileSync(path.join(process.cwd(), 'src', p), 'utf-8');
        for (const [arquivo, trecho] of [
            ['loop/GoalPlanner.ts', "funcao: 'plannerModel'"], ['loop/GoalExecutionLoop.ts', "funcao: 'plannerModel'"], ['loop/GoalExtractor.ts', "funcao: 'classifierModel'"],
            ['memory/DomainRegistry.ts', "funcao: 'classifierModel'"], ['loop/RiskAnalyzer.ts', "funcao: 'riskModel'"], ['loop/AgentLoop.ts', 'funcao: chatProfile?.category'], ['core/agentMediaHandlers.ts', "raciocinioDaFuncao?.('vision'"],
        ]) assert(ler(arquivo).includes(trecho), `${arquivo} informa ${trecho}`);
        assert((ler('loop/AgentLoop.ts').match(/definirNiveis\?\.\(/g) ?? []).length === 2, 'o AgentLoop entrega as escolhas na partida e a cada mudança de configuração');

        // O aprendizado de skills usa o modelo do planejador, e por isso segue o nível dele: a chamada de verdade, até o corpo HTTP.
        const pf = fabrica(CALADO);
        const aprender = async (doPlanejador: string) => {
            const laco = Object.assign(Object.create(GoalExecutionLoop.prototype), { providerFactory: pf, planner: { getModel: () => doPlanejador } }) as { chamarLLMDeAprendizado(pedido: string, goalId: string): Promise<string | null> };
            respostas = ['{"aprender": false}'];
            const texto = await laco.chamarLLMDeAprendizado('revise a tarefa', 's572-goal');
            const c = corpos[corpos.length - 1];
            return { texto, modelo: c.model, think: c.think };
        };
        pf.definirNiveis({ nivel_plannerModel: `high@${NAO_DESLIGA}` });
        const comNivel = await aprender(NAO_DESLIGA);
        assert(comNivel.think === 'high' && comNivel.modelo === NAO_DESLIGA && comNivel.texto === '{"aprender": false}', 'aprendizado de skills: vai no modelo e no nível do planejador', comNivel);
        const trocado = await aprender(OUTRO);
        assert(trocado.think === undefined && trocado.modelo === OUTRO, 'planejador trocado: o aprendizado segue no padrão do novo modelo', trocado);
        pf.definirNiveis({ nivel_chat: `high@${NAO_DESLIGA}` });
        const semNivel = await aprender(NAO_DESLIGA);
        assert(semNivel.think === undefined && semNivel.modelo === NAO_DESLIGA, 'sem nível no planejador: o aprendizado continua como antes', semNivel);
    }

    console.log('\n=== S572-8 — o painel ===');
    {
        const estado = fs.readFileSync(path.join(process.cwd(), 'src/dashboard/public/config/state.js'), 'utf-8');
        const i = estado.indexOf('export function situacaoDoNivel(');
        const situacao = new Function(`${estado.slice(i, estado.indexOf('\n}', i) + 2).replace('export ', '')}\nreturn situacaoDoNivel;`)() as (a: unknown) => { escolhido: string; aviso: string; niveis: string[]; padrao: string };
        const info = { raciocinio: { niveis: ['low', 'high', 'max'], padrao: 'max' } };
        const casos: Array<[string, unknown, string, string]> = [
            ['sem escolha', { valor: '', modelo: 'm', info }, '', ''],
            ['escolha válida', { valor: 'high@m', modelo: 'm', info }, 'high', ''],
            ['modelo trocado', { valor: 'high@velho', modelo: 'm', info }, '', 'outro_modelo'],
            ['nível não declarado', { valor: 'turbo@m', modelo: 'm', info }, '', 'nao_declarado'],
            ['servidor não informa', { valor: 'high@m', modelo: 'm', info: undefined }, '', 'nao_declarado'],
            ['valor malformado', { valor: 'high', modelo: 'm', info }, '', ''],
        ];
        for (const [nome, entrada, escolhido, aviso] of casos) { const s = situacao(entrada); assert(s.escolhido === escolhido && s.aviso === aviso, `${nome}: escolhido="${escolhido}" aviso="${aviso}"`, s); }
    }

    servidor.close();
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
