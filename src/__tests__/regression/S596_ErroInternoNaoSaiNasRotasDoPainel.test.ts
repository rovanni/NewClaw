/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S596 (28/12/2026)
 *
 * ORIGEM: a revisão do S595 (alerta 158 do CodeQL). As outras rotas do painel também devolviam a mensagem crua do erro interno
 * (caminho da máquina, SQL), e quase nenhuma registrava a falha no log.
 *
 * Real: as rotas, o log em arquivo e HTTP numa porta efêmera. Imitado: a memória, o catálogo e as skills, que só falham.
 *
 * REGRESSÃO SE: o conteúdo do erro interno sair em qualquer resposta; a falha não ficar no log; ou a pessoa deixar de ler o motivo
 * que foi escrito para ela.
 *
 * Execução: npx ts-node src/__tests__/regression/S596_ErroInternoNaoSaiNasRotasDoPainel.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s596-'));
const ARQUIVO_DE_LOG = path.join(PASTA, 'auditoria.log');
process.env.LOG_FILE = ARQUIVO_DE_LOG;
process.env.APP_LANG = 'pt-BR';

import express, { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createAvisosRouter } from '../../dashboard/routes/avisos';
import { createConversationsRouter } from '../../dashboard/routes/conversations';
import { createMemoryRouter } from '../../dashboard/routes/memory';
import { createModelsRouter } from '../../dashboard/routes/models';
import { createSkillsRouter } from '../../dashboard/routes/skills';
import { createSystemRouter } from '../../dashboard/routes/system';
import { createVozRouter } from '../../dashboard/routes/voz';
import { createConfigRouter } from '../../dashboard/routes/config';
import { createIntegracoesOpcionaisRouter } from '../../dashboard/routes/integracoesOpcionais';
import { ErroDaIntegracao } from '../../dashboard/integracoesOpcionais/gerenciador';
import { motivoParaAPessoa, responderErro } from '../../dashboard/routes/respostaDeErro';
import { lerPacote } from '../../core/backupDoConhecimento';
import { ProviderFactory } from '../../core/ProviderFactory';
import { ErroParaOUsuario } from '../../shared/errors';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const esperar = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const MARCA = 'MARCA596';
const CRU = `SqliteError: no such column x em /srv/privado/${MARCA}.db`;
/** Qualquer método chamado nele falha com o erro cru. */
const quebrado: unknown = new Proxy({}, { get: (_t, k) => k === 'then' ? undefined : () => { throw new Error(CRU); } });

async function main(): Promise<void> {
    console.log('\n=== S596 — o erro interno não sai nas rotas do painel ===\n');
    const config = { skillsDir: PASTA, localModelsDir: '' } as Record<string, unknown>;
    const ctx = {
        config, memoryManager: quebrado, modelRegistryService: quebrado, skillLearner: quebrado, skillInstaller: quebrado, avisosDoDono: quebrado,
        ownerProfileService: quebrado, controller: { getMemory: () => quebrado },
        providerFactory: Object.assign(Object.create(ProviderFactory.prototype), { providers: new Map([['ollama', {}]]) }),
    } as never;
    const app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, limit: 500, standardHeaders: 'draft-7', legacyHeaders: false }));
    const rotas: Array<[string, Router]> = [
        ['/avisos', createAvisosRouter(ctx)], ['/conversas', createConversationsRouter(ctx)], ['/memoria', createMemoryRouter(ctx)],
        ['/modelos', createModelsRouter(ctx)], ['/skills', createSkillsRouter(ctx)], ['/sistema', createSystemRouter(ctx)],
        ['/voz', createVozRouter(ctx)], ['/config', createConfigRouter(ctx)],
        ['/integracoes', createIntegracoesOpcionaisRouter({
            catalogo: () => [{ id: 'a' }, { id: 'conhecida' }],
            manifesto: async (id: string) => { throw id === 'conhecida' ? new ErroDaIntegracao('já há uma instalação em andamento', 409) : new Error(CRU); },
        } as never)],
    ];
    for (const [base, r] of rotas) app.use(base, r);
    app.get('/tardio', (_req, res) => { res.write('{'); responderErro(res, new Error(CRU)); });
    app.get('/recusa', (_req, res) => responderErro(res, new ErroParaOUsuario('motivo claro'), { status: 422, antes: 'Recusado:' }));
    app.get('/interno', (_req, res) => responderErro(res, { stack: `at /srv/${MARCA}.js:1` }, { status: 422, antes: 'Recusado:' }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pedir = async (metodo: string, rota: string, corpo?: unknown) => {
        const r = await fetch(base + rota, { method: metodo, ...(corpo ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) } : {}) });
        const texto = await r.text();
        let json: Record<string, any> = {};
        try { json = JSON.parse(texto); } catch { /* resposta que não é JSON */ }
        return { status: r.status, texto, json };
    };

    const internos: Array<[string, string, unknown?]> = [
        ['GET', '/avisos'], ['PUT', '/avisos/canal', { canal: 'web' }], ['GET', '/conversas'], ['DELETE', '/conversas'], ['GET', '/memoria/graph'],
        ['GET', '/memoria/stats'], ['GET', '/memoria/search?q=dado-da-pessoa'], ['DELETE', '/memoria/nodes/n1'], ['POST', '/memoria/snapshots', {}],
        ['GET', '/modelos/catalog'], ['GET', '/modelos/judge'], ['GET', '/skills/auto'], ['POST', '/skills/auto/1/approve'], ['POST', '/skills/install', {}],
        ['GET', '/sistema/owner-profile'], ['GET', '/voz/vocabulario'], ['GET', '/config/history'], ['GET', '/integracoes/qualquer'],
    ];
    for (const [metodo, rota, corpo] of internos) {
        const r = await pedir(metodo, rota, corpo);
        assert(r.status === 500 && r.json.code === 'erro_interno' && r.json.success === false && /log do NewClaw/.test(r.json.error) && !r.texto.includes(MARCA),
            `${metodo} ${rota.split('?')[0]}: diz que falhou, sem o erro cru`, r);
    }
    const lista = await pedir('GET', '/integracoes');
    assert(lista.status === 200 && !lista.texto.includes(MARCA) && !!lista.json.integracoes?.[0]?.erro, 'lista de integrações: o item com falha não traz o erro cru', lista);

    assert(lista.json.integracoes?.[1]?.erro === 'já há uma instalação em andamento', '   e o de motivo conhecido diz o motivo', lista.json);

    await esperar(150);
    const linhas = fs.readFileSync(ARQUIVO_DE_LOG, 'utf-8').split('\n').filter(l => l.includes('rota_falhou'));
    assert(linhas.length === internos.length + 1 && linhas.every(l => l.includes(MARCA)), 'cada falha fica no log, com o erro original', linhas.length);
    assert(linhas.some(l => l.includes('DELETE /memoria/nodes/:id')) && !linhas.some(l => l.includes('dado-da-pessoa')), 'o log diz a rota, sem o que a pessoa procurou');

    console.log('\n— o que a pessoa precisa ler continua na tela —');
    const recusa = await pedir('GET', '/recusa');
    assert(recusa.status === 422 && recusa.json.error === 'Recusado: motivo claro' && recusa.json.code === undefined, 'motivo escrito para a pessoa, com o status da recusa', recusa);
    const interno = await pedir('GET', '/interno');
    assert(interno.status === 500 && !interno.texto.includes(MARCA) && interno.json.error.startsWith('Recusado: Erro interno'), 'erro interno na mesma rota: 500, sem a pilha', interno);
    const conhecida = await pedir('GET', '/integracoes/conhecida');
    assert(conhecida.status === 409 && conhecida.json.error === 'já há uma instalação em andamento', 'integração: o motivo conhecido continua', conhecida);
    const semPasta = path.join(PASTA, 'nao-existe');
    const pasta = await pedir('GET', `/modelos/local?dir=${encodeURIComponent(semPasta)}`);
    assert(pasta.status === 200 && pasta.json.error === 'o arquivo ou a pasta não existe', 'pasta de modelos que não existe: diz isso', pasta);
    const zip = path.join(PASTA, 'vazio.zip');
    fs.writeFileSync(zip, Buffer.from('504b0506' + '00'.repeat(18), 'hex'));
    const pacote = await lerPacote(zip).then(() => undefined, (e: unknown) => motivoParaAPessoa(e));
    assert(/não é um backup do NewClaw/.test(pacote ?? ''), 'pacote que não é backup: diz isso', pacote);
    let provedor: unknown;
    try { (ctx as unknown as { providerFactory: ProviderFactory }).providerFactory.setDefaultProvider('outro'); } catch (e) { provedor = e; }
    assert(/"outro" not available/.test(motivoParaAPessoa(provedor) ?? ''), 'provedor que não existe: diz isso', provedor);
    const tardio = await fetch(`${base}/tardio`).then(r => r.text());
    assert(tardio === '{', 'resposta já começada: encerra, sem o erro', tardio);
    process.env.APP_LANG = 'en-US';
    assert(motivoParaAPessoa(Object.assign(new Error(CRU), { code: 'EACCES' })) === 'no permission to access the file or folder', 'os textos seguem o idioma da instalação');
    assert(motivoParaAPessoa(Object.assign(new Error(CRU), { code: 'constructor' })) === undefined, 'código desconhecido é erro interno');

    console.log('\n— nenhuma rota volta a devolver o erro cru —');
    const pastaDasRotas = path.join(__dirname, '../../dashboard/routes');
    // O teste de um provedor mostra a falha de rede do endereço que a pessoa acabou de digitar: é o resultado que ela pediu.
    const PERMITIDAS = ['providers.ts: res.json({ success: true, online: false, models: [], error: errorMessage(err) });'];
    const cruas = fs.readdirSync(pastaDasRotas).filter(f => f.endsWith('.ts')).flatMap(f => fs.readFileSync(path.join(pastaDasRotas, f), 'utf-8').split('\n')
        .filter(l => /\.(json|send|end|write)\(|responder\(/.test(l) && /errorMessage\(|\((e|err|error) as Error\)\.message|\b(err|error)\.message|String\((e|err|error)\)|\.stack\b/.test(l))
        .map(l => `${f}: ${l.trim()}`)).filter(l => !PERMITIDAS.includes(l));
    assert(cruas.length === 0, 'nenhuma resposta usa a mensagem crua do erro', cruas);

    server.close();
    console.log(`\nS596 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
