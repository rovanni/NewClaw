/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S561
 * O que o painel salva no .env continua valendo depois de um reinício pelo PM2.
 *
 * ORIGEM (VPS, 17/12/2026): modelo trocado no painel à 01:22:11, salvo no .env e no banco. No reinício das 14:02 o processo voltou
 * ao modelo anterior (~9x mais caro) e ficou nele por uma semana, sem aviso. O PM2 guarda o ambiente do dia em que o serviço foi
 * registrado — ali, com todas as chaves do .env — e o devolve a cada partida; o `dotenv` não troca variável já definida.
 *
 * REGRESSÃO SE: no serviço do PM2 um valor antigo vencer o .env; uma senha apagada do cofre voltar no reinício; a troca não for informada; um segredo aparecer no aviso; fora do
 * PM2 (instância isolada, CI) o .env passar a vencer quem iniciou o processo; ou o .env faltar sem aviso.
 *
 * Execução: npx ts-node src/__tests__/regression/S561_ReinicioRespeitaOPainel.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { applyEnvUpdates, carregarEnv } from '../../shared/envSerializer';
import { apagarSegredo, guardarSegredo, nomesNoCofre } from '../../shared/segredos';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const RAIZ = path.resolve(__dirname, '../../..');
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s561-'));
let n = 0;
/** Uma instalação: o ecosystem real do projeto, o .env dado e, se pedido, o exemplo. */
function instalacao(env: Record<string, string> | null, exemplo?: string): string {
    const pasta = path.join(BASE, `inst ${++n}`);
    fs.mkdirSync(pasta);
    fs.copyFileSync(path.join(RAIZ, 'ecosystem.config.cjs'), path.join(pasta, 'ecosystem.config.cjs'));
    if (env) fs.writeFileSync(path.join(pasta, '.env'), applyEnvUpdates('', env).content);
    if (exemplo) fs.writeFileSync(path.join(pasta, '.env.example'), exemplo);
    return pasta;
}
/** O ambiente que o PM2 entrega ao serviço desta pasta. */
const doPm2 = (pasta: string, guardado: Record<string, string>): NodeJS.ProcessEnv => ({ pm_id: '0', pm_cwd: pasta, ...guardado });

try {
    console.log('\n=== S561-1 — serviço do PM2: vale o que o painel salvou ===');
    {
        const pasta = instalacao({ OLLAMA_MODEL: 'modelo-novo', MODEL_CHAT: 'modelo-novo', APP_LANG: 'pt-BR', MODEL_VISION: '', NOVA: 'x' });
        const env = doPm2(pasta, { OLLAMA_MODEL: 'modelo-antigo', MODEL_CHAT: 'modelo-antigo', APP_LANG: 'pt-BR', MODEL_VISION: 'visao-antiga' });
        const r = carregarEnv(pasta, env);
        assert(env.OLLAMA_MODEL === 'modelo-novo' && env.MODEL_CHAT === 'modelo-novo', 'o modelo do painel vence o guardado', env);
        assert(env.MODEL_VISION === '', 'campo esvaziado no painel também vale', env.MODEL_VISION);
        assert(env.NOVA === 'x', 'chave nova do .env é carregada');
        assert(JSON.stringify(r.trocadas.sort()) === '["MODEL_CHAT","MODEL_VISION","OLLAMA_MODEL"]', 'informa só as que mudaram', r.trocadas);
        assert(r.avisos.length === 0, 'sem aviso quando está tudo no lugar', r.avisos);

        // Segunda troca, com o PM2 ainda preso ao primeiro valor.
        const arq = path.join(pasta, '.env');
        fs.writeFileSync(arq, applyEnvUpdates(fs.readFileSync(arq, 'utf-8'), { OLLAMA_MODEL: 'modelo-3' }).content);
        const env2 = doPm2(pasta, { OLLAMA_MODEL: 'modelo-antigo' });
        carregarEnv(pasta, env2);
        assert(env2.OLLAMA_MODEL === 'modelo-3', 'trocar de novo: a escolha mais nova vale', env2.OLLAMA_MODEL);
    }

    console.log('\n=== S561-2 — o que o ecosystem define continua com o serviço ===');
    {
        const pasta = instalacao({ LOG_FILE: './outro.log', NODE_ENV: 'development', OLLAMA_MODEL: 'a' });
        const env = doPm2(pasta, { LOG_FILE: 'do-servico.log', NODE_ENV: 'production' });
        const r = carregarEnv(pasta, env);
        assert(env.LOG_FILE === 'do-servico.log' && env.NODE_ENV === 'production', 'LOG_FILE e NODE_ENV não mudam', env);
        assert(r.trocadas.length === 0 && env.OLLAMA_MODEL === 'a', 'e não são dadas como trocadas', r.trocadas);
        const semEcosystem = instalacao({ OLLAMA_MODEL: 'a' });
        fs.rmSync(path.join(semEcosystem, 'ecosystem.config.cjs'));
        const r2 = carregarEnv(semEcosystem, doPm2(semEcosystem, {}));
        assert(r2.avisos.some(a => a.includes('ecosystem.config.cjs')), 'sem o ecosystem: avisa', r2.avisos);
    }

    console.log('\n=== S561-3 — fora do serviço do PM2, vale quem iniciou o processo ===');
    {
        const pasta = instalacao({ OLLAMA_MODEL: 'do-arquivo', SO_ARQUIVO: '1' });
        const direto: NodeJS.ProcessEnv = { OLLAMA_MODEL: 'de-quem-iniciou' };
        const r = carregarEnv(pasta, direto);
        assert(direto.OLLAMA_MODEL === 'de-quem-iniciou' && direto.SO_ARQUIVO === '1', 'sem PM2: a variável passada ganha, o resto vem do arquivo', direto);
        assert(r.trocadas.length === 0 && r.soNoPm2.length === 0, 'e nada é dado como trocado');
        // Instância isolada aberta por um processo que roda no PM2: herda pm_id e pm_cwd, mas está em outra pasta.
        const filho = { ...doPm2(instalacao({}), { OLLAMA_MODEL: 'de-quem-iniciou' }) };
        carregarEnv(pasta, filho);
        assert(filho.OLLAMA_MODEL === 'de-quem-iniciou', 'filho do serviço em outra pasta não é o serviço', filho.OLLAMA_MODEL);
    }

    console.log('\n=== S561-4 — faltas são ditas, nunca caladas ===');
    {
        const pasta = instalacao(null);
        const env = doPm2(pasta, { OLLAMA_MODEL: 'guardado' });
        const r = carregarEnv(pasta, env);
        assert(r.avisos.length === 1 && r.avisos[0].includes('.env não lido (ENOENT)'), 'sem .env: diz que valem os valores do PM2', r.avisos);
        assert(env.OLLAMA_MODEL === 'guardado', 'e não apaga o que há');

        const apagada = instalacao({ OLLAMA_MODEL: 'a' }, 'OLLAMA_MODEL=\n# SEARXNG_URL=\nLOG_FILE=\nMODEL_CODE=\n');
        const env2 = doPm2(apagada, { SEARXNG_URL: 'http://exemplo.invalid', LOG_FILE: 'x', PATH: 'y' });
        const r2 = carregarEnv(apagada, env2);
        assert(JSON.stringify(r2.soNoPm2) === '["SEARXNG_URL"]', 'chave apagada do .env e ainda no PM2 é informada', r2.soNoPm2);
        assert(env2.SEARXNG_URL === 'http://exemplo.invalid', 'e continua valendo: não se adivinha se foi de propósito');
    }

    console.log('\n=== S561-5a — senha apagada do cofre não volta no reinício ===');
    {
        const pasta = instalacao({ OLLAMA_MODEL: 'a' });
        const arq = path.join(pasta, '.env');
        const antes = process.env.SEGREDO_FICTICIA_561;
        guardarSegredo('ficticia_561', 'valor-ficticio', arq);
        guardarSegredo('outra_561', 'outro-ficticio', arq);
        apagarSegredo('ficticia_561', arq);
        delete process.env.SEGREDO_OUTRA_561;
        const env = doPm2(pasta, { SEGREDO_FICTICIA_561: 'valor-ficticio', SEGREDO_OUTRA_561: 'outro-ficticio' });
        const r = carregarEnv(pasta, env);
        assert(antes === undefined && nomesNoCofre(env).join() === 'outra_561', 'a apagada some, a que ficou continua', nomesNoCofre(env));
        assert(r.apagadasDoCofre.join() === 'SEGREDO_FICTICIA_561', 'e o nome dela é informado', r.apagadasDoCofre);
        const semArquivo = instalacao(null);
        const env2 = doPm2(semArquivo, { SEGREDO_OUTRA_561: 'outro-ficticio' });
        carregarEnv(semArquivo, env2);
        assert(env2.SEGREDO_OUTRA_561 === 'outro-ficticio', 'sem .env legível não se sabe o que foi apagado: nada é retirado');
    }

    console.log('\n=== S561-5 — partida real do NewClaw: aplica antes de tudo e avisa sem mostrar valores ===');
    {
        // O próprio src/index.ts, num processo com o ambiente do PM2. O carregamento e os avisos são as primeiras linhas dele; sem
        // token do Telegram a partida segue e é encerrada aqui.
        const pasta = instalacao({ OLLAMA_MODEL: 'modelo-novo', GEMINI_API_KEY: 'segredo-ficticio-novo' });
        const sonda = path.join(pasta, 'sonda.cjs');
        fs.writeFileSync(sonda, `
            process.env.TS_NODE_PROJECT = ${JSON.stringify(path.join(RAIZ, 'tsconfig.json'))};
            process.env.TS_NODE_TRANSPILE_ONLY = 'true';
            require(${JSON.stringify(path.join(RAIZ, 'node_modules/ts-node/register'))});
            const Modulo = require('module'); const original = Modulo._load;
            // O primeiro módulo do Core que o index carrega já tem de ver a configuração salva.
            Modulo._load = function (pedido, ...resto) {
                if (pedido === './core/AgentController') {
                    console.log('NO-CORE=' + process.env.OLLAMA_MODEL);
                    return { AgentController: class {} };
                }
                return original.call(this, pedido, ...resto);
            };
            setTimeout(() => process.exit(0), 1500);
            process.on('uncaughtException', () => process.exit(0));
            require(${JSON.stringify(path.join(RAIZ, 'src/index.ts'))});
        `);
        const saida = spawnSync(process.execPath, [sonda], {
            cwd: pasta, encoding: 'utf-8', timeout: 120000,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), HOME: pasta, USERPROFILE: pasta,
                ...doPm2(pasta, { OLLAMA_MODEL: 'modelo-antigo', GEMINI_API_KEY: 'segredo-ficticio-antigo' }) } as NodeJS.ProcessEnv,
        });
        const texto = `${saida.stdout}\n${saida.stderr}`;
        assert(texto.includes('NO-CORE=modelo-novo'), 'o Core já nasce com o modelo do painel', texto.slice(0, 800));
        assert(/\[CONFIG\].*valeu o \.env.*OLLAMA_MODEL/.test(texto), 'o log diz que o valor antigo do PM2 foi trocado', texto.slice(0, 800));
        const aviso = texto.split('\n').find(l => l.includes('valeu o .env')) ?? '';
        assert(aviso.includes('GEMINI_API_KEY') && !/segredo-ficticio|modelo-(novo|antigo)/.test(aviso), 'só o nome da chave aparece, nunca o valor', aviso);
    }
} finally {
    fs.rmSync(BASE, { recursive: true, force: true });
}

console.log(`\nS561: ${passed} passou, ${failed} falhou`);
process.exit(failed > 0 ? 1 : 0);
