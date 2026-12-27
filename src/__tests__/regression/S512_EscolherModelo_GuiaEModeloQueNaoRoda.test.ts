/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S512 (QA da aba Config › Modelos › Escolher Modelo, 08/12/2026)
 *
 * A operadora não achava como trocar o juiz e não sabia que tipo de modelo escolher para Classificador, GoalPlanner e
 * RiskAnalyzer. O QA da tela achou 11 problemas. Este teste cobre os que têm comportamento verificável:
 *
 * S512-1 — modelo local cujos arquivos sumiram do disco: o Ollama ainda o lista em /api/tags (e anuncia "completion"), mas
 *          /api/show responde com erro. O catálogo marca 'unavailable' com a resposta do servidor; sem resposta do servidor
 *          não há evidência e o modelo segue disponível; modelo de nuvem não é consultado.
 * S512-2 — POST /api/models/judge/medir recusa (409) medir um modelo que o servidor diz que não roda, sem chamar o modelo.
 * S512-3 — "local"/"nuvem" sai do fato do catálogo (remote_host), não do nome: um modelo de nuvem chamado "...-cloud" era
 *          marcado "local" pelo Dashboard.
 * S512-4 — a tela: guia (para que serve / quando roda / que modelo escolher) para os 10 itens nos três idiomas, título do
 *          alvo, "Usar este para tudo" confirma o que muda, aviso do juiz pela medição, linha indisponível não selecionável,
 *          Medir onde a velocidade pesa, seção e aba no endereço.
 *
 * Execução: npx ts-node src/__tests__/regression/S512_EscolherModelo_GuiaEModeloQueNaoRoda.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as http from 'http';
import express from 'express';
import { OllamaProvider } from '../../core/OllamaProvider';
import { createModelsRouter } from '../../dashboard/routes/models';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const ler = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

const ERRO_DO_OLLAMA = 'read GGUF metadata "/modelos/blobs/sha256-abc": open /modelos/blobs/sha256-abc: no such file or directory';

async function main(): Promise<void> {

console.log('\n=== S512-1 — o catálogo marca o modelo local que não roda ===');
{
    const consultados: string[] = [];
    const servidor = http.createServer((req, res) => {
        let corpo = '';
        req.on('data', d => { corpo += d; });
        req.on('end', () => {
            if (req.url === '/api/tags') {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ models: [
                    { name: 'modelo-local-ok', capabilities: ['completion', 'tools'] },
                    { name: 'modelo-sem-arquivos', capabilities: ['completion'] },
                    { name: 'modelo-servidor-caiu', capabilities: ['completion'] },
                    { name: 'modelo-da-nuvem', capabilities: ['completion'], remote_host: 'https://exemplo.invalid' },
                ] }));
                return;
            }
            if (req.url === '/api/show') {
                const nome = JSON.parse(corpo).model as string;
                consultados.push(nome);
                if (nome === 'modelo-sem-arquivos' || nome === 'modelo-da-nuvem') { res.statusCode = 500; res.end(JSON.stringify({ error: ERRO_DO_OLLAMA })); return; }
                if (nome === 'modelo-servidor-caiu') { req.socket.destroy(); return; }
                res.end(JSON.stringify({ capabilities: ['completion'] }));
                return;
            }
            res.statusCode = 404; res.end();
        });
    });
    await new Promise<void>(r => servidor.listen(0, '127.0.0.1', () => r()));
    const porta = (servidor.address() as { port: number }).port;
    const provedor = new OllamaProvider(`http://127.0.0.1:${porta}`, '', '');
    const modelos = await provedor.discoverModels({ conferirArquivos: true });
    // Revisão de 08/12: a janela de contexto é lida no meio do turno; lá a lista não espera uma chamada por modelo.
    const antes = consultados.length;
    const janela = await provedor.discoverModels();
    servidor.close();
    assert(consultados.length === antes && janela.every(m => m.status === 'available'), 'sem conferirArquivos, nenhum /api/show (caminho do turno)', consultados.slice(antes));
    const registro = ler('src/core/ModelRegistryService.ts');
    assert(/ollama\.discoverModels\(\{ conferirArquivos: true \}\)/.test(registro), 'o catálogo (ModelRegistryService) pede a conferência dos arquivos');
    const por = Object.fromEntries(modelos.map(m => [m.id, m]));
    assert(por['modelo-sem-arquivos']?.status === 'unavailable', 'modelo que /api/show não consegue abrir fica "unavailable"', por['modelo-sem-arquivos']);
    assert(por['modelo-sem-arquivos']?.unavailableReason === ERRO_DO_OLLAMA, 'o motivo é a resposta do servidor, nas palavras dele', por['modelo-sem-arquivos']?.unavailableReason);
    assert(por['modelo-local-ok']?.status === 'available' && !por['modelo-local-ok']?.unavailableReason, 'modelo que abre segue disponível');
    assert(por['modelo-servidor-caiu']?.status === 'available', 'sem resposta do servidor não há evidência: o modelo segue como listado');
    // Desde a ADR-062 o modelo de nuvem também é consultado (níveis de raciocínio), mas a resposta não decide se ele roda.
    assert(por['modelo-da-nuvem']?.status === 'available' && !por['modelo-da-nuvem']?.unavailableReason, 'modelo de nuvem não tem arquivo aqui: erro no /api/show não o torna indisponível', por['modelo-da-nuvem']);
}

console.log('\n=== S512-2 — Medir recusa o modelo que não roda ===');
{
    const chamados: Array<string | undefined> = [];
    const ctx: any = {
        config: {},
        modelRegistryService: { getCatalog: async () => [
            { id: 'modelo-sem-arquivos', provider: 'ollama', label: 'a', capabilities: ['chat'], status: 'unavailable', unavailableReason: ERRO_DO_OLLAMA },
        ] },
        providerFactory: {
            modeloPermitidoPelaSoberania: () => true,
            getBudgetAuxiliar: () => ({ timeoutMs: 30_000, origem: 'padrao', latenciaTipicaMs: null }),
            chatWithFallback: async (_m: unknown, _t: unknown, _p: unknown, _to: unknown, _s: unknown, modelo: string | undefined) => {
                chamados.push(modelo);
                return { status: 'success', content: '{}', attempts: [] };
            },
        },
    };
    const app = express();
    app.use(express.json());
    app.use('/api/models', createModelsRouter(ctx));
    const servidor = app.listen(0);
    const base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}/api/models`;
    const resp = await fetch(`${base}/judge/medir`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'modelo-sem-arquivos' }) });
    const corpo: any = await resp.json();
    servidor.close();
    assert(resp.status === 409 && chamados.length === 0, 'Medir um modelo que não roda é recusado sem chamar o modelo', { status: resp.status, chamados });
    assert(typeof corpo.error === 'string' && corpo.error.includes(ERRO_DO_OLLAMA), 'a recusa repete o que o servidor disse', corpo.error);
}

console.log('\n=== S512-3 — local ou nuvem pelo fato do catálogo ===');
{
    const estado = ler('src/dashboard/public/config/state.js');
    const i = estado.indexOf('export function ondeRodaOModelo(id) {');
    assert(i >= 0, 'state.js tem a regra única ondeRodaOModelo(id)');
    const corpo = estado.slice(estado.indexOf('{', i) + 1, estado.indexOf('\n}', i));
    const onde = (catalogo: unknown[], id: string): string =>
        new Function('providersStore', 'id', corpo)({ get: () => catalogo }, id) as string;
    const catalogo = [
        { id: 'deepseek-v4.1-flash:1017-cloud', provider: 'ollama', remoteHost: 'https://ollama.com' },
        { id: 'gemma-local', provider: 'ollama' },
        { id: 'modelo-de-outro-provedor', provider: 'gemini' },
    ];
    assert(onde(catalogo, 'deepseek-v4.1-flash:1017-cloud') === 'cloud', 'modelo com remote_host é de nuvem, seja qual for o nome');
    assert(onde(catalogo, 'gemma-local') === 'local', 'modelo do Ollama sem remote_host roda nesta máquina');
    assert(onde(catalogo, 'modelo-de-outro-provedor') === '' && onde(catalogo, 'fora-do-catalogo') === '', 'sem fato, sem rótulo');
    assert(onde([{ id: 'llama3.1:latest', provider: 'ollama' }], 'llama3.1') === 'local', 'modelo sem etiqueta acha o ":latest" do catálogo');
    const assistente = ler('src/dashboard/public/config/components/ConfigWizard.js');
    assert(/chatCapable\(m\) && m\.status !== 'unavailable'/.test(assistente), 'o assistente de configuração não oferece modelo que não roda');
    const dashboard = ler('src/dashboard/public/config/views/DashboardView.js');
    assert(/ondeRodaOModelo\(model\)/.test(dashboard) && !/includes\(':cloud'\) \? 'cloud' : 'local'/.test(dashboard), 'o Dashboard usa a regra do catálogo, não o nome');
}

console.log('\n=== S512-4 — a tela ===');
{
    // Os módulos do painel são ES modules do navegador: um erro de sintaxe só aparece ao abrir a página ("Erro ao carregar
    // view"). As checagens de texto abaixo passaram com o ModelosView.js quebrado na primeira versão desta correção.
    for (const rel of ['views/ModelosView.js', 'views/DashboardView.js', 'state.js', 'app.js']) {
        const copia = path.join(os.tmpdir(), `S512-${process.pid}-${path.basename(rel, '.js')}.mjs`);
        fs.copyFileSync(path.join(process.cwd(), 'src/dashboard/public/config', rel), copia);
        let erro = '';
        try { execFileSync(process.execPath, ['--check', copia], { stdio: 'pipe' }); } catch (e) { erro = String((e as { stderr?: Buffer }).stderr ?? e); }
        fs.rmSync(copia, { force: true });
        assert(erro === '', `${rel}: sintaxe válida como ES module`, erro.split('\n').slice(0, 4).join(' | '));
    }
    const view = ler('src/dashboard/public/config/views/ModelosView.js');
    const shared = ler('src/dashboard/public/shared.js');
    const app = ler('src/dashboard/public/config/app.js');
    const itens = ['chat', 'code', 'vision', 'light', 'analysis', 'execution', 'classifierModel', 'plannerModel', 'riskModel', 'observerModel'];
    for (const k of itens) {
        for (const parte of ['what', 'when', 'pick']) {
            const chave = `ml_guide_${k}_${parte}`;
            assert((shared.match(new RegExp(`\\b${chave}:`, 'g')) || []).length === 3, `${chave}: presente nos três idiomas`);
        }
    }
    for (const k of ['ml_guide_label_what', 'ml_guide_label_when', 'ml_guide_label_pick', 'ml_routing_target_title', 'ml_routing_steps', 'ml_routing_current_of',
        'speed_tag_measured', 'speed_tag_failed', 'speed_measure_done', 'speed_measure_failed', 'ml_unavailable_status', 'ml_unavailable_pick_toast',
        'ml_routing_apply_all_confirm', 'judge_applyall_warn', 'judge_applyall_unmeasured']) {
        assert((shared.match(new RegExp(`\\b${k}:`, 'g')) || []).length === 3, `${k}: presente nos três idiomas`);
    }
    const guiaPicks = itens.map(k => (shared.match(new RegExp(`ml_guide_${k}_pick: "([^"]*)"`)) || [])[1] || '').join(' ');
    assert(!/glm|gemma|qwen|llama|deepseek|kimi|gpt|claude|mistral|nomic/i.test(guiaPicks), 'o guia descreve o tipo de modelo, nunca um nome');
    assert(/guiaDaCategoria\(metaSelecionada\.key\)/.test(view) && /id="rt-targetTitle"/.test(view) && /ml_routing_target_title/.test(view), 'o guia e o título do alvo aparecem para o item selecionado');
    assert(/ml_routing_current_of/.test(view), '"Modelo atual" diz de qual item é');
    assert(/confirm\(t\('ml_routing_apply_all_confirm'/.test(view), '"Usar este para tudo" confirma mostrando o que muda');
    const inicioAviso = view.indexOf("// O juiz acompanha \"usar para tudo\"");
    const trechoAviso = inicioAviso >= 0 ? view.slice(inicioAviso, view.indexOf("document.getElementById('rt-applyBtn')", inicioAviso)) : '';
    assert(/fato\?\.classe === 'lento'/.test(trechoAviso) && !/capabilities\?\.includes\('reasoning'\)/.test(trechoAviso), 'o aviso do juiz sai da medição, não da etiqueta Raciocínio');
    assert(/tr\.dataset\.unavailable/.test(view) && /data-unavailable=/.test(view) && /model-row-unavailable/.test(view), 'linha de modelo que não roda é marcada e não pode ser escolhida');
    assert(/model-row-selected/.test(view) && /\.model-row-selected/.test(ler('src/dashboard/public/config/config.css')), 'a linha escolhida tem destaque próprio');
    assert((view.match(/medeVelocidade: true/g) || []).length === 3, 'Medir aparece no juiz, no classificador e no RiskAnalyzer');
    assert(/history\.replaceState\(null, '', '#' \+ page\)/.test(app) && /location\.hash/.test(app), 'a seção vai para o endereço e é reaberta ao recarregar');
    assert(/#modelos\/\$\{tabBtn\.dataset\.tab\}/.test(view), 'a aba de Modelos vai para o endereço');
}

console.log(`\n${'─'.repeat(60)}`);
console.log(`S512 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
if (failed > 0) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
