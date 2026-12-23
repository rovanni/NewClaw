/**
 * weather — Previsão do tempo via open-meteo.com
 * Rápido, sem API key, dados em tempo real, ideal para código aberto.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
const log = createLogger('WeatherTool');

/**
 * A busca por nome devolveu mais de uma cidade (ou nenhuma no estado/país pedido) e a ferramenta não escolhe
 * (achado A2, ADR-056 Fase 0; `NUNCA_ADIVINHAR.md`). Não cai no wttr.in: ele resolveria o mesmo nome por palpite.
 */
class CidadeNaoDeterminada extends Error {}

interface CandidatoDeCidade {
    latitude: number; longitude: number; name: string;
    country?: string; country_code?: string; admin1?: string;
    [key: string]: unknown;
}

function normalizar(texto: unknown): string {
    return String(texto ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

function descreverCandidato(c: CandidatoDeCidade): string {
    return [c.name, c.admin1, c.country].filter(Boolean).join(', ');
}

/**
 * Escolhe a cidade só quando a escolha é um fato: um lugar só com aquele nome, ou um lugar só no estado/país que veio
 * depois da vírgula ("Cidade, Estado" ou "Cidade, Estado, País"). Lugares com mesmo nome, estado e país contam como um
 * (o primeiro da busca). Senão, lança `CidadeNaoDeterminada` com as candidatas, para o agente perguntar ou repetir a
 * chamada com o estado.
 */
export function escolherCidade(pedido: string, resultados: CandidatoDeCidade[]): CandidatoDeCidade {
    const [nome, ...qualificadores] = pedido.split(',').map(p => p.trim()).filter(Boolean);
    // A busca do open-meteo é aproximada: para "Curitiba" ela devolve também "Curitibanos" e "Curitiba Airport"
    // (medido em 13/12/2026). Nome parecido não é homônimo: só conta quem tem o nome igual (sem acento e caixa).
    const exatos = resultados.filter(r => normalizar(r.name) === normalizar(nome));
    if (exatos.length === 0) {
        throw new CidadeNaoDeterminada(`Nenhuma cidade com o nome exato "${nome}". Nomes parecidos encontrados: `
            + `${resultados.map(descreverCandidato).join('; ')}. Não escolhi nenhuma: chame de novo com o nome exato, `
            + 'ou pergunte ao usuário.');
    }
    const distintos: CandidatoDeCidade[] = [];
    const vistos = new Set<string>();
    for (const r of exatos) {
        const chave = `${normalizar(r.name)}|${normalizar(r.admin1)}|${normalizar(r.country)}`;
        if (!vistos.has(chave)) { vistos.add(chave); distintos.push(r); }
    }
    const escolhidos = qualificadores.length === 0 ? distintos : distintos.filter(c =>
        qualificadores.every(q => [c.admin1, c.country, c.country_code].some(v => v && normalizar(v) === normalizar(q))));
    const lista = distintos.map(descreverCandidato).join('; ');
    if (escolhidos.length === 1) return escolhidos[0];
    if (escolhidos.length === 0) {
        throw new CidadeNaoDeterminada(`Nenhuma cidade "${pedido}" com esse estado/país. Cidades com esse nome: ${lista}. `
            + 'Não escolhi nenhuma: chame de novo com o estado ou o país de uma delas, ou pergunte ao usuário qual é.');
    }
    throw new CidadeNaoDeterminada(`Há ${escolhidos.length} cidades com o nome "${pedido}": ${escolhidos.map(descreverCandidato).join('; ')}. `
        + 'Não escolhi nenhuma: chame de novo com o estado ou o país (ex.: "Nome, Estado"), se a conversa ou a memória disserem qual é, '
        + 'ou pergunte ao usuário.');
}

export class WeatherTool implements ToolExecutor {
    name = 'weather';
    description = 'Obtém a previsão do tempo atual para qualquer cidade. Use quando o usuário perguntar sobre clima, temperatura, chuva, ou previsão do tempo. Sempre use esta ferramenta para clima — NÃO use web_search para isso.';
    parameters = {
        type: 'object',
        properties: {
            // Sem exemplos de cidade: num parâmetro obrigatório, o exemplo vira o palpite. Num
            // incidente real (03/08/2026) o modelo chamou esta ferramenta com o primeiro exemplo
            // que estava escrito aqui, para um usuário que não havia informado cidade nenhuma e
            // mora em outro estado — e o resultado foi apresentado como se fosse o clima dele.
            // A instrução substitui o exemplo.
            city: {
                type: 'string',
                description: 'Cidade informada pelo usuário nesta conversa, ou já conhecida da memória. '
                    + 'NUNCA invente nem use uma cidade de exemplo: se nenhuma cidade for conhecida, '
                    + 'pergunte ao usuário em vez de chamar esta ferramenta. '
                    + 'Para cidade cujo nome existe em mais de um lugar, inclua estado e/ou país depois de vírgula, o estado por extenso (a sigla não é reconhecida) '
                    + '("Nome, Estado" ou "Nome, Estado, País"); a ferramenta não escolhe entre cidades homônimas.',
            },
            format: { type: 'string', enum: ['simple', 'detailed', 'full'], description: 'Nível de detalhe: simple (1 linha), detailed (resumo), full (completo). Padrão: detailed' }
        },
        required: ['city']
    };

    private getWeatherDescription(code: number): string {
        // WMO Weather interpretation codes (WW)
        const codes: Record<number, string> = {
            0: 'Céu limpo ☀️',
            1: 'Principalmente claro 🌤️',
            2: 'Parcialmente nublado ⛅',
            3: 'Nublado ☁️',
            45: 'Nevoeiro 🌫️',
            48: 'Nevoeiro com geada 🌫️❄️',
            51: 'Chuvisco leve 🌧️',
            53: 'Chuvisco moderado 🌧️',
            55: 'Chuvisco denso 🌧️',
            56: 'Chuvisco congelante leve 🌧️❄️',
            57: 'Chuvisco congelante denso 🌧️❄️',
            61: 'Chuva leve ☔',
            63: 'Chuva moderada ☔',
            65: 'Chuva forte ☔',
            66: 'Chuva congelante leve ☔❄️',
            67: 'Chuva congelante forte ☔❄️',
            71: 'Queda de neve leve 🌨️',
            73: 'Queda de neve moderada 🌨️',
            75: 'Queda de neve forte 🌨️',
            77: 'Grãos de neve 🌨️',
            80: 'Pancadas de chuva leves 🌦️',
            81: 'Pancadas de chuva moderadas 🌦️',
            82: 'Pancadas de chuva violentas ⛈️',
            85: 'Pancadas de neve leves 🌨️',
            86: 'Pancadas de neve fortes 🌨️',
            95: 'Trovoada leve ou moderada 🌩️',
            96: 'Trovoada com granizo leve ⛈️❄️',
            99: 'Trovoada com granizo forte ⛈️❄️'
        };
        return codes[code] || 'Desconhecido ❓';
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const city = (args.city as string || '').trim();
        const format = (args.format as string) || 'detailed';

        if (!city) {
            return { success: false, output: '', error: 'Cidade não informada.' };
        }

        // Try sources in order: open-meteo → wttr.in → cached
        const sources = [
            { name: 'open-meteo', fn: () => this.fetchOpenMeteo(city, format) },
            { name: 'wttr.in', fn: () => this.fetchWttrIn(city, format) },
        ];

        for (const source of sources) {
            try {
                const result = await source.fn();
                if (result.success) return result;
            } catch (error) {
                if (error instanceof CidadeNaoDeterminada) {
                    log.info(`[WeatherTool] ${source.name}: cidade não determinada para "${city}" — sem palpite, sem outra fonte`);
                    return { success: false, output: '', error: error.message };
                }
                log.warn(`[WeatherTool] ${source.name} failed for ${city}: ${errorMessage(error)}`);
            }
        }

        // All sources failed
        return { success: false, output: '', error: `Não foi possível obter a previsão do tempo para "${city}" no momento. Tente novamente em alguns minutos.` };
    }

    /**
     * Primary: Open-Meteo API (no key required, good for coordinates)
     */
    private async fetchOpenMeteo(city: string, format: string): Promise<ToolResult> {
        // 1. Geocoding
        // A busca é só pelo nome (antes da vírgula); estado e país filtram as candidatas. `count=10`: com `count=1` a
        // primeira homônima era usada sem aviso (achado A2).
        const nome = city.split(',')[0].trim();
        const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(nome)}&count=10&language=pt`;
        const geoRes = await fetch(geoUrl, { signal: AbortSignal.timeout(10000) });
        if (!geoRes.ok) throw new Error('Falha ao buscar a cidade na API de geocoding.');

        const geoData = await geoRes.json() as { results?: CandidatoDeCidade[] };
        if (!geoData.results || geoData.results.length === 0) {
            throw new Error(`Cidade "${city}" não encontrada.`);
        }

        const location = escolherCidade(city, geoData.results);
        const lat = location.latitude;
        const lon = location.longitude;
        
        const adminPart = location.admin1 ? `${location.admin1} - ` : '';
        const countryPart = location.country || '';
        const cityName = `${location.name}, ${adminPart}${countryPart}`.replace(/,\s*$/, '');

        // 2. Weather (current + 7-day daily forecast for weekend queries)
        const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=7`;
        const weatherRes = await fetch(weatherUrl, { signal: AbortSignal.timeout(10000) });
        if (!weatherRes.ok) throw new Error('Falha ao buscar o clima na API do open-meteo.');

        const weatherData = await weatherRes.json() as {
            current?: {
                temperature_2m?: number; apparent_temperature?: number; relative_humidity_2m?: number;
                precipitation?: number; weather_code?: number; wind_speed_10m?: number;
                [key: string]: unknown;
            };
            current_units?: { temperature_2m?: string; apparent_temperature?: string; relative_humidity_2m?: string; precipitation?: string; wind_speed_10m?: string; [key: string]: unknown };
            daily?: {
                time?: string[]; weather_code?: number[]; temperature_2m_max?: number[];
                temperature_2m_min?: number[]; precipitation_probability_max?: number[];
                [key: string]: unknown;
            };
            [key: string]: unknown;
        };
        const current = weatherData.current;
        const units = weatherData.current_units;
        const daily = weatherData.daily;

        if (!current || !units) throw new Error('Open-Meteo: dados de clima indisponíveis.');
        const desc = this.getWeatherDescription(current.weather_code ?? 0);
        const temp = `${current.temperature_2m}${units.temperature_2m}`;
        const feelsLike = `${current.apparent_temperature}${units.apparent_temperature}`;
        const wind = `${current.wind_speed_10m}${units.wind_speed_10m}`;
        const humidity = `${current.relative_humidity_2m}${units.relative_humidity_2m}`;
        const precip = `${current.precipitation}${units.precipitation}`;

        // Build multi-day forecast (skip today index 0, already shown as current)
        const DAYS_PT: Record<number, string> = { 0: 'Dom', 1: 'Seg', 2: 'Ter', 3: 'Qua', 4: 'Qui', 5: 'Sex', 6: 'Sáb' };
        let dailyForecast = '';
        if (daily && daily.time && daily.time.length > 1) {
            const lines: string[] = [];
            for (let i = 1; i < daily.time.length; i++) {
                const date = daily.time[i];
                const code = daily.weather_code?.[i];
                const max = daily.temperature_2m_max?.[i];
                const min = daily.temperature_2m_min?.[i];
                const precip = daily.precipitation_probability_max?.[i];
                if (code === undefined) continue;
                const dayLabel = i === 1 ? 'Amanhã' : DAYS_PT[new Date(date + 'T12:00:00').getDay()] || date;
                const dayDesc = this.getWeatherDescription(code);
                let line = `${dayLabel} (${date}): ${dayDesc}`;
                if (min !== undefined && max !== undefined) line += `, ${min}°C–${max}°C`;
                if (precip !== undefined) line += `, chuva ${precip}%`;
                lines.push(line);
            }
            dailyForecast = lines.length ? '\n' + lines.join('\n') : '';
        }

        let output = '';
        switch (format) {
            case 'simple':
                output = `${cityName}: ${desc}, ${temp}${dailyForecast ? ' | ' + dailyForecast.split('\n')[1]?.trim() : ''}`;
                break;
            case 'full':
                output = `Previsão completa para ${cityName}:\nCondição atual: ${desc}\nTemperatura: ${temp} (Sensação de ${feelsLike})\nVento: ${wind}\nUmidade: ${humidity}\nPrecipitação: ${precip}${dailyForecast}`;
                break;
            case 'detailed':
            default:
                output = `${cityName} agora: ${desc} | ${temp} | Vento: ${wind} | Umidade: ${humidity}${dailyForecast}`;
                break;
        }

        return { success: true, output };
    }

    /**
     * Fallback: wttr.in (simple format, no key required)
     */
    private async fetchWttrIn(city: string, format: string): Promise<ToolResult> {
        // wttr.in supports JSON format
        const url = `https://wttr.in/${encodeURIComponent(city)}?format=j1`;
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`wttr.in falhou: ${res.status}`);

        const data = await res.json() as {
            current_condition?: Array<{
                temp_C?: string; FeelsLikeC?: string; humidity?: string; windspeedKmph?: string;
                lang_pt?: Array<{ value?: string }>; weatherDesc?: Array<{ value?: string }>;
                [key: string]: unknown;
            }>;
            weather?: Array<{
                maxtempC?: string; mintempC?: string;
                hourly?: Array<{ lang_pt?: Array<{ value?: string }>; weatherDesc?: Array<{ value?: string }>; [key: string]: unknown }>;
                [key: string]: unknown;
            }>;
            [key: string]: unknown;
        };
        const current = data?.current_condition?.[0];
        if (!current) throw new Error('wttr.in: sem dados de clima atual');

        const temp = `${current.temp_C}°C`;
        const feelsLike = `${current.FeelsLikeC}°C`;
        const humidity = `${current.humidity}%`;
        const wind = `${current.windspeedKmph} km/h`;
        const desc = current.lang_pt?.[0]?.value || current.weatherDesc?.[0]?.value || 'Indisponível';

        // Multi-day forecast from wttr.in (up to 3 days available)
        const DAYS_PT2: Record<number, string> = { 0: 'Dom', 1: 'Seg', 2: 'Ter', 3: 'Qua', 4: 'Qui', 5: 'Sex', 6: 'Sáb' };
        const forecastDays = data?.weather || [];
        const dailyLines: string[] = [];
        for (let i = 1; i < forecastDays.length; i++) {
            const day = forecastDays[i];
            const tMax = day.maxtempC;
            const tMin = day.mintempC;
            const tDesc = day.hourly?.[4]?.lang_pt?.[0]?.value || day.hourly?.[4]?.weatherDesc?.[0]?.value || '';
            const label = i === 1 ? 'Amanhã' : DAYS_PT2[new Date().getDay() + i] || `+${i}d`;
            dailyLines.push(`${label}: ${tDesc}, ${tMin}°C–${tMax}°C`);
        }
        const dailyForecast2 = dailyLines.length ? '\n' + dailyLines.join('\n') : '';

        let output = '';
        switch (format) {
            case 'simple':
                output = `${city}: ${desc}, ${temp}${dailyLines[0] ? ' | ' + dailyLines[0] : ''}`;
                break;
            case 'full':
                output = `Previsão para ${city}:\nCondição atual: ${desc}\nTemperatura: ${temp} (Sensação de ${feelsLike})\nVento: ${wind}\nUmidade: ${humidity}${dailyForecast2}`;
                break;
            case 'detailed':
            default:
                output = `${city} agora: ${desc} | ${temp} | Vento: ${wind} | Umidade: ${humidity}${dailyForecast2}`;
                break;
        }

        return { success: true, output };
    }
}