/**
 * S519 — A previsão do tempo não escolhe entre cidades homônimas (achado A2, ADR-056 Fase 0).
 *
 * Antes, `weather` buscava a cidade com `count=1` e usava o primeiro resultado: um nome que existe em mais de um
 * estado era resolvido para um deles sem aviso. Agora:
 *   - um lugar só com o nome → previsão normal;
 *   - mais de um, sem estado/país → erro com as candidatas, sem previsão e SEM cair no wttr.in (que adivinharia);
 *   - "Nome, Estado" (sem acento ou caixa importarem) → só a cidade daquele estado;
 *   - estado que não bate → erro com as candidatas, sem wttr.in;
 *   - geocoding fora do ar continua caindo no wttr.in, como antes.
 *
 * Nomes de cidade fictícios. O `fetch` é substituído; nenhuma chamada de rede.
 *
 * Execução: npx ts-node src/__tests__/regression/S519_ClimaNaoEscolheCidadeHomonima.test.ts
 */
import { WeatherTool, escolherCidade } from '../../tools/weather';

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}

const A = { name: 'Vila Exemplo', admin1: 'Estado Á', country: 'Brasil', country_code: 'BR', latitude: -10.5, longitude: -50.25 };
const B = { name: 'Vila Exemplo', admin1: 'Estado B', country: 'Brasil', country_code: 'BR', latitude: -20.75, longitude: -40.125 };
const A_DUPLICADA = { ...A, latitude: -10.6, longitude: -50.3 };
const UNICA = { name: 'Cidade Única', admin1: 'Estado C', country: 'Brasil', country_code: 'BR', latitude: -5.5, longitude: -35.5 };

const PREVISAO = {
    current: { temperature_2m: 25, apparent_temperature: 26, relative_humidity_2m: 70, precipitation: 0, weather_code: 0, wind_speed_10m: 10 },
    current_units: { temperature_2m: '°C', apparent_temperature: '°C', relative_humidity_2m: '%', precipitation: 'mm', wind_speed_10m: 'km/h' },
    daily: { time: ['2026-12-14', '2026-12-15'], weather_code: [0, 61], temperature_2m_max: [30, 28], temperature_2m_min: [20, 19], precipitation_probability_max: [5, 80] },
};

interface Chamada { url: string }
let chamadas: Chamada[] = [];
let geocodingFora = false;
let resultadosDoGeocoding: unknown[] = [];

const fetchOriginal = globalThis.fetch;
globalThis.fetch = (async (entrada: string | URL | Request) => {
    const url = String(entrada);
    chamadas.push({ url });
    const resposta = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://geocoding-api.open-meteo.com/')) {
        return geocodingFora ? resposta(503, {}) : resposta(200, { results: resultadosDoGeocoding });
    }
    if (url.startsWith('https://api.open-meteo.com/')) return resposta(200, PREVISAO);
    if (url.startsWith('https://wttr.in/')) return resposta(500, {});
    return resposta(404, {});
}) as typeof fetch;

async function rodar(city: string, resultados: unknown[]) {
    chamadas = [];
    resultadosDoGeocoding = resultados;
    return new WeatherTool().execute({ city, format: 'detailed' });
}

const foiAoWttr = () => chamadas.some(c => c.url.startsWith('https://wttr.in/'));
const previsaoPedida = () => chamadas.find(c => c.url.startsWith('https://api.open-meteo.com/'))?.url || '';

async function main(): Promise<void> {
    try {
        console.log('\n=== S519.1 — um lugar só: previsão normal; a busca usa count=10 e só o nome ===');
        const r1 = await rodar('Cidade Única', [UNICA]);
        assert(r1.success === true && /Cidade Única, Estado C - Brasil agora/.test(r1.output), 'previsão sai com o lugar escolhido', r1);
        assert(/count=10/.test(chamadas[0]?.url || '') && !/count=1&/.test(chamadas[0]?.url || ''), 'geocoding pede várias candidatas', chamadas[0]);

        console.log('\n=== S519.2 — homônimas em estados diferentes, sem estado: não escolhe, não cai no wttr.in ===');
        const r2 = await rodar('Vila Exemplo', [A, B]);
        assert(r2.success === false, 'sem previsão', r2);
        assert(/Há 2 cidades com o nome "Vila Exemplo"/.test(r2.error || ''), 'erro diz quantas', r2.error);
        assert(/Vila Exemplo, Estado Á, Brasil/.test(r2.error || '') && /Vila Exemplo, Estado B, Brasil/.test(r2.error || ''), 'erro lista as duas candidatas', r2.error);
        assert(/Não escolhi nenhuma/.test(r2.error || ''), 'erro diz que não escolheu', r2.error);
        assert(previsaoPedida() === '', 'nenhuma previsão foi pedida', chamadas);
        assert(!foiAoWttr(), 'não chamou o wttr.in', chamadas);

        console.log('\n=== S519.3 — "Nome, Estado" escolhe aquela, sem importar acento e caixa ===');
        const r3 = await rodar('Vila Exemplo, estado a', [A, B]);
        assert(r3.success === true, 'previsão sai', r3);
        assert(/latitude=-10\.5&longitude=-50\.25/.test(previsaoPedida()), 'coordenadas da cidade do estado pedido', previsaoPedida());
        assert(/name=Vila%20Exemplo&/.test(chamadas[0]?.url || ''), 'geocoding recebe só o nome, sem o estado', chamadas[0]);
        const r3b = await rodar('Vila Exemplo, Estado B, BR', [A, B]);
        assert(r3b.success === true && /latitude=-20\.75&longitude=-40\.125/.test(previsaoPedida()), 'estado + código do país também escolhem', previsaoPedida());

        console.log('\n=== S519.4 — estado que não bate: candidatas, sem wttr.in ===');
        const r4 = await rodar('Vila Exemplo, Estado Z', [A, B]);
        assert(r4.success === false && /Nenhuma cidade "Vila Exemplo, Estado Z"/.test(r4.error || ''), 'erro diz que não há nesse estado', r4.error);
        assert(/Estado Á/.test(r4.error || '') && /Estado B/.test(r4.error || ''), 'lista as que existem', r4.error);
        assert(!foiAoWttr(), 'não chamou o wttr.in', chamadas);

        console.log('\n=== S519.5 — mesmo nome, mesmo estado e país contam como um lugar ===');
        const r5 = await rodar('Vila Exemplo', [A, A_DUPLICADA]);
        assert(r5.success === true && /latitude=-10\.5&longitude=-50\.25/.test(previsaoPedida()), 'usa a primeira da busca', previsaoPedida());

        console.log('\n=== S519.5b — nome parecido não é homônimo (a busca do open-meteo é aproximada) ===');
        const PARECIDA = { name: 'Vila Exemplozinho', admin1: 'Estado D', country: 'Brasil', country_code: 'BR', latitude: -1, longitude: -1 };
        const AEROPORTO = { name: 'Vila Exemplo Airport', admin1: 'Estado B', country: 'Brasil', country_code: 'BR', latitude: -2, longitude: -2 };
        const r5b = await rodar('Vila Exemplo', [A, PARECIDA, AEROPORTO]);
        assert(r5b.success === true && /latitude=-10\.5&longitude=-50\.25/.test(previsaoPedida()), 'só a de nome igual conta: previsão sai', previsaoPedida());
        const r5c = await rodar('Vila Exempl', [A, PARECIDA]);
        assert(r5c.success === false && /Nenhuma cidade com o nome exato "Vila Exempl"/.test(r5c.error || '') && /Vila Exemplozinho/.test(r5c.error || ''),
            'sem nome igual: não escolhe e lista os parecidos', r5c.error);
        assert(!foiAoWttr(), 'não chamou o wttr.in', chamadas);

        console.log('\n=== S519.6 — geocoding fora do ar continua caindo no wttr.in ===');
        geocodingFora = true;
        const r6 = await rodar('Cidade Única', [UNICA]);
        geocodingFora = false;
        assert(foiAoWttr(), 'tentou o wttr.in', chamadas);
        assert(r6.success === false && /Não foi possível obter a previsão/.test(r6.error || ''), 'com as duas fontes fora, o erro de sempre', r6);

        console.log('\n=== S519.7 — escolherCidade isolada ===');
        assert(escolherCidade('Cidade Única', [UNICA as never]).latitude === -5.5, 'um resultado → ele');
        let lancou = false;
        try { escolherCidade('Vila Exemplo', [A as never, B as never]); } catch { lancou = true; }
        assert(lancou, 'dois estados sem qualificador → lança');
        // 23/12/2026: dois modelos escreveram a sigla do estado e perderam uma rodada; a ferramenta não adivinha sigla, então o parâmetro avisa.
        let siglaRecusada = false;
        try { escolherCidade('Vila Exemplo, EA', [A as never, B as never]); } catch { siglaRecusada = true; }
        assert(siglaRecusada && /estado por extenso/.test(new WeatherTool().parameters.properties.city.description), 'sigla do estado: recusada, e o parâmetro diz para escrever por extenso');
    } finally {
        globalThis.fetch = fetchOriginal;
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
