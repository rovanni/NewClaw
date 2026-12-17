/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S520 (13/12/2026)
 *
 * Fundação das responsabilidades delegadas (ADR-056, sprint RD-1): tabelas, máquina de estados, avaliador da condição,
 * diferença contra o que já foi visto e deduplicação de ocorrências.
 *
 * REGRESSÃO SE:
 * - campo ausente ou de tipo errado virar "falso" em vez de "indeterminado" (NUNCA_ADIVINHAR);
 * - texto numérico for convertido para número;
 * - a diferença deixar de distinguir novo, mudado e igual, ou deixar de dizer quais campos mudaram;
 * - uma transição proibida passar, ou um estado final mudar;
 * - o modo SAFE deixar de exigir aprovação para ativar (D1). DEVELOPER e GOD ativam sem ela;
 * - duas responsabilidades com a mesma consulta criarem duas fontes;
 * - a mesma chave abrir duas ocorrências enquanto uma está aberta, ou não abrir de novo depois de encerrada;
 * - a ocorrência deixar de guardar a regra e a versão da especificação do momento;
 * - os dados não sobreviverem a fechar e reabrir o banco;
 * - mudanças de ciclo de vida deixarem de ir para o `owner_audit_log`.
 *
 * Execução: npx ts-node src/__tests__/regression/S520_ResponsabilidadesFundacao.test.ts
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { OwnerProfileService } from '../../services/OwnerProfileService';
import {
    avaliarCondicao, diferencaContraVistos, hashEstavel, jsonEstavel, validarCondicao, Condicao, ContextoDoItem,
} from '../../services/avaliadorDaCondicao';
import {
    ResponsabilidadesStore, decidirTransicao, chaveDaFonte, validarEspecificacao, EspecificacaoDaResponsabilidade,
    DefinicaoDaFonte, RegraDaResponsabilidade,
} from '../../services/ResponsabilidadesStore';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const ITEM_IGUAL: ContextoDoItem = { novo: false, camposMudados: [] };

const FONTE_SERVICO: DefinicaoDaFonte = {
    tipo: 'ferramenta', ferramenta: 'api_request', argumentos: { url: 'http://servico.exemplo/saude', method: 'GET' }, campoChave: 'nome',
};

function regra(fonteId: number, extra: Partial<RegraDaResponsabilidade> = {}): RegraDaResponsabilidade {
    return { id: 'R1', fonteId, condicao: { tipo: 'comparar', campo: 'status', operador: '!=', valor: 200 }, prioridade: 'ALTO', ...extra };
}

function especificacao(fonteId: number, extra: Partial<EspecificacaoDaResponsabilidade> = {}): EspecificacaoDaResponsabilidade {
    return {
        fontes: [{ fonteId, intervaloSegundos: 300 }],
        regras: [regra(fonteId)],
        escopo: { tipo: 'avisar' },
        encerramento: { tipo: 'ate_cancelar' },
        entrega: { avisarVoltaAoNormal: true },
        ...extra,
    };
}

(async () => {
    console.log('\n=== S520.1 — avaliador: comparação, ausência e tipo ===');
    {
        const c: Condicao = { tipo: 'comparar', campo: 'uso', operador: '>=', valor: 90 };
        assert(avaliarCondicao(c, { uso: 95 }, ITEM_IGUAL).veredito === 'verdadeiro', '95 >= 90 é verdadeiro');
        assert(avaliarCondicao(c, { uso: 50 }, ITEM_IGUAL).veredito === 'falso', '50 >= 90 é falso');
        const ausente = avaliarCondicao(c, {}, ITEM_IGUAL);
        assert(ausente.veredito === 'indeterminado' && ausente.comparacoes[0].motivo === 'campo ausente', 'campo ausente é indeterminado, com motivo', ausente);
        const texto = avaliarCondicao(c, { uso: '95' }, ITEM_IGUAL);
        assert(texto.veredito === 'indeterminado', 'texto "95" não vira número: indeterminado', texto);
        const nulo = avaliarCondicao(c, { uso: null }, ITEM_IGUAL);
        assert(nulo.veredito === 'indeterminado', 'null é ausente, não zero');
        const r = avaliarCondicao(c, { uso: 95 }, ITEM_IGUAL);
        assert(r.comparacoes[0].observado === 95 && r.comparacoes[0].esperado === 90 && r.comparacoes[0].campo === 'uso', 'a comparação guarda observado e esperado, para a explicação', r);
        const eq: Condicao = { tipo: 'comparar', campo: 'estado', operador: '==', valor: 'parado' };
        assert(avaliarCondicao(eq, { estado: 'parado' }, ITEM_IGUAL).veredito === 'verdadeiro', '== entre textos');
        assert(avaliarCondicao(eq, { estado: 0 }, ITEM_IGUAL).veredito === 'indeterminado', '== com tipo diferente é indeterminado, não falso');
        assert(avaliarCondicao({ tipo: 'comparar', campo: 'a.b', operador: '<', valor: 3 }, { a: { b: 2 } }, ITEM_IGUAL).veredito === 'verdadeiro', 'campo por caminho com ponto');
    }

    console.log('\n=== S520.2 — avaliador: lista, novo, mudou, todas e alguma ===');
    {
        const lista: Condicao = { tipo: 'em_lista', campo: 'remetente', valores: ['a@exemplo.org', 'b@exemplo.org'] };
        assert(avaliarCondicao(lista, { remetente: 'a@exemplo.org' }, ITEM_IGUAL).veredito === 'verdadeiro', 'em_lista: pertence');
        assert(avaliarCondicao(lista, { remetente: 'z@exemplo.org' }, ITEM_IGUAL).veredito === 'falso', 'em_lista: não pertence');
        assert(avaliarCondicao(lista, {}, ITEM_IGUAL).veredito === 'indeterminado', 'em_lista: ausente é indeterminado');
        assert(avaliarCondicao(lista, { remetente: ['a@exemplo.org'] }, ITEM_IGUAL).veredito === 'indeterminado', 'em_lista: objeto não é comparável');
        assert(avaliarCondicao({ tipo: 'item_novo' }, {}, { novo: true, camposMudados: [] }).veredito === 'verdadeiro', 'item_novo com item novo');
        assert(avaliarCondicao({ tipo: 'item_novo' }, {}, ITEM_IGUAL).veredito === 'falso', 'item_novo com item já visto');
        const mudou: Condicao = { tipo: 'item_mudou', campos: ['status'] };
        assert(avaliarCondicao(mudou, {}, { novo: false, camposMudados: ['status', 'hora'] }).veredito === 'verdadeiro', 'item_mudou no campo pedido');
        assert(avaliarCondicao(mudou, {}, { novo: false, camposMudados: ['hora'] }).veredito === 'falso', 'item_mudou só em outro campo é falso');
        assert(avaliarCondicao({ tipo: 'item_mudou' }, {}, { novo: true, camposMudados: [] }).veredito === 'falso', 'item novo não conta como mudado');

        const v: Condicao = { tipo: 'comparar', campo: 'x', operador: '>', valor: 1 };
        const f: Condicao = { tipo: 'comparar', campo: 'x', operador: '<', valor: 1 };
        const i: Condicao = { tipo: 'comparar', campo: 'ausente', operador: '>', valor: 1 };
        const item = { x: 5 };
        assert(avaliarCondicao({ tipo: 'todas', condicoes: [v, v] }, item, ITEM_IGUAL).veredito === 'verdadeiro', 'todas: V e V');
        assert(avaliarCondicao({ tipo: 'todas', condicoes: [v, i] }, item, ITEM_IGUAL).veredito === 'indeterminado', 'todas: V e ? é indeterminado');
        assert(avaliarCondicao({ tipo: 'todas', condicoes: [f, i] }, item, ITEM_IGUAL).veredito === 'falso', 'todas: F e ? é falso');
        assert(avaliarCondicao({ tipo: 'alguma', condicoes: [f, i] }, item, ITEM_IGUAL).veredito === 'indeterminado', 'alguma: F e ? é indeterminado');
        assert(avaliarCondicao({ tipo: 'alguma', condicoes: [v, i] }, item, ITEM_IGUAL).veredito === 'verdadeiro', 'alguma: V e ? é verdadeiro');
        assert(avaliarCondicao({ tipo: 'todas', condicoes: [v, f] }, item, ITEM_IGUAL).comparacoes.length === 2, 'composição guarda todas as comparações');
        assert(avaliarCondicao({ tipo: 'todas', condicoes: [] }, item, ITEM_IGUAL).veredito === 'indeterminado', 'lista vazia é indeterminada, não verdadeira');
    }

    console.log('\n=== S520.3 — validação da condição vinda de fora ===');
    {
        assert(validarCondicao({ tipo: 'comparar', campo: 'x', operador: '>=', valor: 1 }) === null, 'comparação válida');
        assert(/exige número/.test(validarCondicao({ tipo: 'comparar', campo: 'x', operador: '>=', valor: '1' }) || ''), '">=" com texto é recusado');
        assert(/operador/.test(validarCondicao({ tipo: 'comparar', campo: 'x', operador: '~', valor: 1 }) || ''), 'operador desconhecido é recusado');
        assert(/tipo/.test(validarCondicao({ tipo: 'regex', padrao: '.*' }) || ''), 'tipo fora da lista (ex.: regex) é recusado');
        assert(/condicoes\[1\]/.test(validarCondicao({ tipo: 'todas', condicoes: [{ tipo: 'item_novo' }, { tipo: 'x' }] }) || ''), 'erro aninhado aponta o caminho');
    }

    console.log('\n=== S520.4 — diferença contra o que já foi visto ===');
    {
        const primeira = diferencaContraVistos([{ nome: 'web', status: 200 }, { nome: 'db', status: 200 }], 'nome', {});
        assert(primeira.novos.length === 2 && primeira.mudados.length === 0, 'primeira observação: tudo novo');
        const segunda = diferencaContraVistos([{ status: 200, nome: 'web' }, { nome: 'db', status: 500 }, { nome: 'fila', status: 200 }], 'nome', primeira.vistos);
        assert(segunda.iguais.map(x => x.chave).join() === 'web', 'mesmo conteúdo com chaves em outra ordem é igual', segunda.iguais);
        assert(segunda.mudados.length === 1 && segunda.mudados[0].chave === 'db' && segunda.mudados[0].camposMudados.join() === 'status', 'mudado, com o campo que mudou', segunda.mudados);
        assert(segunda.novos.map(x => x.chave).join() === 'fila', 'novo de verdade');
        const sem = diferencaContraVistos([{ status: 1 }, { nome: '', status: 2 }, { nome: 'a' }, { nome: 'a', x: 1 }], 'nome', {});
        assert(sem.semChave.length === 2 && sem.chavesRepetidas.join() === 'a' && sem.novos.length === 1, 'sem chave e chave repetida ficam registrados, fora dos grupos', sem);
        assert(jsonEstavel({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}', 'JSON estável ordena em todos os níveis');
        assert(hashEstavel({ a: 1, b: 2 }) === hashEstavel({ b: 2, a: 1 }), 'hash estável não depende da ordem');
    }

    console.log('\n=== S520.5 — máquina de estados e modos (D1) ===');
    {
        const safe = decidirTransicao('proposta', 'ativar', { modo: 'safe' });
        assert(!safe.ok && /SAFE/.test(safe.motivo), 'SAFE: ativar sem aprovação é recusado', safe);
        assert(decidirTransicao('proposta', 'ativar', { modo: 'safe', aprovadoPeloDono: true }).ok, 'SAFE: com aprovação do dono, ativa');
        assert(decidirTransicao('proposta', 'ativar', { modo: 'developer' }).ok, 'DEVELOPER: ativa sem aprovação');
        assert(decidirTransicao('proposta', 'ativar', { modo: 'god' }).ok, 'GOD: ativa sem aprovação');
        assert(!decidirTransicao('proposta', 'pausar', { modo: 'god' }).ok, 'proposta não pausa');
        assert(!decidirTransicao('ativa', 'ativar', { modo: 'god' }).ok, 'ativa não ativa de novo');
        assert(decidirTransicao('suspensa', 'retomar', { modo: 'safe' }).ok, 'suspensa retoma');
        const final = decidirTransicao('cancelada', 'retomar', { modo: 'god' });
        assert(!final.ok && /estado final/.test(final.motivo), 'estado final não muda, nem no GOD', final);
        assert(!decidirTransicao('concluida', 'cancelar', { modo: 'god' }).ok, 'concluída não é cancelada');
    }

    console.log('\n=== S520.6 — especificação e chave da fonte ===');
    {
        const a = chaveDaFonte({ tipo: 'ferramenta', ferramenta: 'weather', argumentos: { city: 'Cidade A', format: 'json' }, campoChave: 'hora' });
        const b = chaveDaFonte({ tipo: 'ferramenta', ferramenta: 'weather', argumentos: { format: 'json', city: 'Cidade A' }, campoChave: 'hora' });
        const c = chaveDaFonte({ tipo: 'ferramenta', ferramenta: 'weather', argumentos: { format: 'json', city: 'Cidade B' }, campoChave: 'hora' });
        assert(a === b && a !== c, 'mesma consulta com argumentos em outra ordem dá a mesma chave; outra cidade, outra chave');
        assert(chaveDaFonte({ tipo: 'comando', comando: ' df -h ', campoChave: 'm' }) === chaveDaFonte({ tipo: 'comando', comando: 'df -h', campoChave: 'm' }), 'comando: espaços nas pontas não mudam a chave');
        assert(validarEspecificacao(especificacao(1)) === null, 'especificação completa é válida');
        assert(/avisarVoltaAoNormal/.test(validarEspecificacao(especificacao(1, { entrega: {} as never })) || ''), 'D15: volta ao normal precisa ser escolhida na criação');
        assert(/intervaloSegundos/.test(validarEspecificacao(especificacao(1, { fontes: [{ fonteId: 1, intervaloSegundos: 0 }] })) || ''), 'intervalo não tem padrão: zero é recusado');
        assert(/não está em fontes/.test(validarEspecificacao(especificacao(1, { regras: [regra(2)] })) || ''), 'regra para fonte fora da lista é recusada');
        assert(/faixa/.test(validarEspecificacao(especificacao(1, { regras: [regra(1, { faixa: { min: 'ALTO', max: 'BAIXO' } })] })) || ''), 'faixa invertida é recusada');
        assert(/fora da faixa/.test(validarEspecificacao(especificacao(1, { regras: [regra(1, { prioridade: 'CRITICO', faixa: { min: 'BAIXO', max: 'ALTO' } })] })) || ''), 'prioridade fora da própria faixa é recusada');
        assert(/repetido/.test(validarEspecificacao(especificacao(1, { regras: [regra(1), regra(1)] })) || ''), 'id de regra repetido é recusado');
    }

    console.log('\n=== S520.7 — repositório com SQLite real em arquivo, auditoria e reabertura ===');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's520-'));
    const arquivo = path.join(dir, 'newclaw.db');
    let respId = 0;
    let fonteId = 0;
    let ocorrenciaId = 0;
    {
        const db = new Database(arquivo);
        const perfil = new OwnerProfileService(db);
        let relogio = new Date('2026-12-13T12:00:00.000Z');
        const store = new ResponsabilidadesStore(db, {
            auditar: (valor, origem, bloqueado) => perfil.auditarResponsabilidade(valor, origem, bloqueado),
            agora: () => relogio,
        });
        const tabelas = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(t => t.name);
        assert(['responsabilidades', 'vigia_fontes', 'vigia_ocorrencias'].every(t => tabelas.includes(t)), 'as três tabelas existem', tabelas);
        new ResponsabilidadesStore(db);
        assert(true, 'criar as tabelas de novo no mesmo banco não falha (IF NOT EXISTS)');

        const fonte = store.obterOuCriarFonte(FONTE_SERVICO);
        const mesma = store.obterOuCriarFonte({ ...FONTE_SERVICO, argumentos: { method: 'GET', url: 'http://servico.exemplo/saude' } });
        assert(fonte.id === mesma.id, 'a mesma consulta reusa a fonte');
        assert(!fonte.jaObservada && fonte.estadoDoDisjuntor === 'CLOSED', 'fonte nasce sem observação e com disjuntor fechado');
        let erroFonte = '';
        try { store.obterOuCriarFonte({ tipo: 'ferramenta', ferramenta: 'x', argumentos: {} } as never); } catch (e) { erroFonte = (e as Error).message; }
        assert(/campoChave/.test(erroFonte), 'fonte sem campo-chave é recusada', erroFonte);
        fonteId = fonte.id;

        let erroResp = '';
        try {
            store.criarResponsabilidade({ titulo: 'x', objetivo: 'y', conversaOrigem: 'c', canalOrigem: 'web', modoNaCriacao: 'safe', especificacao: especificacao(999), origem: 'teste' });
        } catch (e) { erroResp = (e as Error).message; }
        assert(/fonte 999 não existe/.test(erroResp), 'responsabilidade com fonte inexistente é recusada', erroResp);

        const resp = store.criarResponsabilidade({
            titulo: 'Serviço do homelab', objetivo: 'Me avise se o serviço cair.', conversaOrigem: '1000001', canalOrigem: 'telegram',
            modoNaCriacao: 'safe', especificacao: especificacao(fonte.id), origem: 'conversa',
        });
        respId = resp.id;
        assert(resp.estado === 'proposta' && resp.versao === 1, 'nasce proposta, versão 1');
        assert(store.intervaloDaFonte(fonte.id) === null, 'fonte sem responsabilidade ativa não tem intervalo (fica parada)');

        const recusa = store.transicionar(resp.id, 'ativar', { modo: 'safe', origem: 'conversa' });
        assert(!recusa.ok && store.obter(resp.id)!.estado === 'proposta', 'SAFE sem aprovação: continua proposta');
        relogio = new Date('2026-12-13T12:05:00.000Z');
        const ativa = store.transicionar(resp.id, 'ativar', { modo: 'safe', aprovadoPeloDono: true, motivo: 'aprovada pelo dono', origem: 'conversa' });
        const lida = store.obter(resp.id)!;
        assert(ativa.ok && lida.estado === 'ativa' && lida.estadoDesde === '2026-12-13T12:05:00.000Z' && lida.motivoDoEstado === 'aprovada pelo dono', 'ativa com data e motivo', lida);
        assert(store.intervaloDaFonte(fonte.id) === 300, 'fonte com responsabilidade ativa: intervalo = o pedido');
        assert(store.responsabilidadesDaFonte(fonte.id).map(r => r.id).join() === String(resp.id), 'responsabilidades ativas da fonte');

        const segunda = store.criarResponsabilidade({
            titulo: 'Outra no mesmo serviço', objetivo: 'Também me avise.', conversaOrigem: '1000001', canalOrigem: 'telegram',
            modoNaCriacao: 'god', especificacao: especificacao(fonte.id, { fontes: [{ fonteId: fonte.id, intervaloSegundos: 60 }] }), origem: 'conversa',
        });
        store.transicionar(segunda.id, 'ativar', { modo: 'god', origem: 'conversa' });
        assert(store.intervaloDaFonte(fonte.id) === 60, 'duas responsabilidades na fonte: vale o menor intervalo');
        store.transicionar(segunda.id, 'cancelar', { modo: 'god', origem: 'conversa', motivo: 'teste' });
        assert(store.intervaloDaFonte(fonte.id) === 300 && store.obter(segunda.id)!.encerradaEm !== null, 'cancelada sai da conta e ganha data de encerramento');

        const nova = store.atualizarEspecificacao(resp.id, especificacao(fonte.id, { regras: [regra(fonte.id, { prioridade: 'CRITICO' })] }), 'conversa');
        assert(nova.ok && nova.versao === 2, 'especificação nova vira versão 2', nova);
        assert(!store.atualizarEspecificacao(segunda.id, especificacao(fonte.id), 'conversa').ok, 'cancelada não aceita especificação nova');
        assert(!store.atualizarEspecificacao(resp.id, especificacao(fonte.id, { escopo: { tipo: 'acoes', acoes: [] } }), 'conversa').ok, 'escopo de ações sem ação é recusado');

        const base = {
            responsabilidadeId: resp.id, fonteId: fonte.id, consultadaEm: relogio.toISOString(), chaveDoItem: 'web',
            camposObservados: { nome: 'web', status: 500 }, regra: regra(fonte.id), comparacoes: [{ condicao: 'status != 200', observado: 500 }],
            prioridade: 'ALTO' as const, origemDaPrioridade: 'regra R1', chave: 'R1:web',
        };
        const o1 = store.abrirOcorrencia(base);
        assert(o1.criada, 'primeira ocorrência é criada');
        const o2 = store.abrirOcorrencia({ ...base, consultadaEm: '2026-12-13T12:10:00.000Z' });
        assert(!o2.criada && o1.criada && o2.repetidaDe === o1.id, 'mesma chave com a primeira aberta: não abre outra', o2);
        const outra = store.abrirOcorrencia({ ...base, chave: 'R1:db', chaveDoItem: 'db' });
        assert(outra.criada, 'outra chave abre a sua');
        ocorrenciaId = o1.criada ? o1.id : 0;
        const lidaO = store.obterOcorrencia(ocorrenciaId)!;
        assert(lidaO.versaoDaEspecificacao === 2 && lidaO.regra?.id === 'R1' && lidaO.tipo === 'condicao' && lidaO.resultado === 'pendente', 'ocorrência guarda versão, regra, tipo condicao e nasce pendente', lidaO);
        assert(store.encerrarOcorrencia(ocorrenciaId) && !store.encerrarOcorrencia(ocorrenciaId), 'encerra uma vez só');
        const o3 = store.abrirOcorrencia({ ...base, consultadaEm: '2026-12-13T13:00:00.000Z' });
        assert(o3.criada, 'depois de encerrada, a mesma chave abre um episódio novo');
        assert(store.ocorrenciasAbertas(resp.id).length === 2, 'abertas: db e o episódio novo de web');
        assert(store.listarOcorrencias({ responsabilidadeId: resp.id, resultados: ['pendente'] }).length === 3, 'listar por responsabilidade e resultado');
        let erroPrio = '';
        try { store.abrirOcorrencia({ ...base, chave: 'x', prioridade: 'URGENTE' as never }); } catch (e) { erroPrio = (e as Error).message; }
        assert(/prioridade inválida/.test(erroPrio), 'prioridade fora da lista é recusada');

        store.gravarObservacao(fonte.id, { web: { hash: 'h', campos: { status: 'x' } } }, [{ nome: 'web' }]);

        const auditoria = db.prepare("SELECT attempted_value AS v, source AS s, blocked AS b FROM owner_audit_log WHERE event_type = 'responsabilidade' ORDER BY id").all() as Array<{ v: string; s: string; b: number }>;
        const acoes = auditoria.map(a => JSON.parse(a.v).acao);
        assert(acoes.filter(a => a === 'criada').length === 2 && acoes.includes('transicao') && acoes.includes('especificacao'), 'criação, transição e especificação vão para o owner_audit_log', acoes);
        const recusada = auditoria.find(a => JSON.parse(a.v).acao === 'transicao_recusada');
        assert(!!recusada && recusada.b === 1 && recusada.s === 'conversa', 'a recusa do SAFE fica auditada como bloqueada', recusada);
        db.close();
    }
    {
        const db = new Database(arquivo);
        const store = new ResponsabilidadesStore(db);
        const r = store.obter(respId)!;
        assert(r.estado === 'ativa' && r.versao === 2 && r.especificacao.regras[0].prioridade === 'CRITICO', 'depois de reabrir: estado, versão e especificação', r);
        const f = store.obterFonte(fonteId)!;
        assert(f.jaObservada && f.vistos.web?.hash === 'h' && f.ultimoSucesso !== null, 'depois de reabrir: o último visto da fonte', f);
        assert(store.obterOcorrencia(ocorrenciaId)!.encerradaEm !== null, 'depois de reabrir: o episódio encerrado continua encerrado');
        const repetida = store.abrirOcorrencia({
            responsabilidadeId: respId, fonteId, consultadaEm: 'x', chaveDoItem: 'db', camposObservados: {}, regra: regra(fonteId),
            comparacoes: [], prioridade: 'ALTO', origemDaPrioridade: 'regra R1', chave: 'R1:db',
        });
        assert(!repetida.criada, 'depois de reabrir: a deduplicação vale (índice persistido)');
        db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });

    console.log(`\n${passed} passaram, ${failed} falharam\n`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
