/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S506 (30/11/2026)
 *
 * Campo com tipo diferente do declarado no esquema recusa a chamada antes do despacho, em todas as ferramentas.
 *
 * INCIDENTE (VPS, 30/11/2026): "Me lembra de pagar o mercado pago dia 03/12/2026" falhou depois de 14 minutos. O modelo
 * mandou ao `schedule` o campo `params` como objeto (`{"message": "…"}`); o esquema pede texto JSON. O objeto chegou ao
 * `.run()` do better-sqlite3, que lê objeto como parâmetros nomeados, e a gravação caiu com "Too few parameter values
 * were provided" em cinco tentativas. A mensagem não dizia o que estava errado, e o replanejamento passou a ler o
 * código-fonte do agente por `exec_command` atrás da causa. O `validateToolArgs` conferia nome, obrigatório e enum, não
 * o tipo. No teste real da correção, o modelo mandou `params` como objeto em todas as chamadas, e a operadora decidiu que o
 * esquema passa a declarar objeto (ADR-046): a chamada da produção agora passa, e texto em `params` é recusado.
 *
 * REGRESSÃO SE: um campo com tipo diferente do declarado chegar à ferramenta; a recusa deixar de dizer o tipo esperado
 * e o recebido; `number` deixar de aceitar inteiro; `null` num campo opcional passar a ser recusado; um tipo fora dos
 * seis do JSON Schema passar a ser julgado; ou os tipos que as produções mandam hoje (levantados nos goals das duas, em
 * 30/11/2026) passarem a ser recusados.
 *
 * Execução: npx ts-node src/__tests__/regression/S506_TipoDoCampoConferidoAntesDoDespacho.test.ts
 */
import Database from 'better-sqlite3';
import { validateToolArgs } from '../../core/ToolRegistry';
import { SchedulerService } from '../../services/SchedulerService';
import { ScheduleTool } from '../../tools/schedule_tool';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// Os argumentos exatos de uma das tentativas gravadas no goal da VPS (sem o campo `task_id`, que já vinha errado à parte).
const DA_PRODUCAO = {
    action: 'create', label: 'Pagar conta do mercado (03/12/2026)', time: '0 9 3 12 *', type_action: 'reminder',
    params: { message: 'Lembrete: hoje, 03/12/2026, é o dia de pagar a conta do mercado.' }, active: true,
};

(async () => {
    console.log('\n🧪 S506 — tipo do campo conferido antes do despacho\n');

    console.log('O caso da produção');
    {
        const svc = new SchedulerService(':memory:', new Database(':memory:'));
        const tool = new ScheduleTool(svc);
        tool.setContext('conversa-S506', 'telegram');

        // A causa, reproduzida: o objeto que chega ao SQLite vira parâmetros nomeados, e o erro não diz o que está errado.
        let doSqlite = '';
        try { svc.createTask('conversa-S506', 'x', '0 9 * * 1', 'custom', DA_PRODUCAO.params as unknown as string); } catch (e) { doSqlite = (e as Error).message; }
        assert(/Too few parameter values/.test(doSqlite), 'a causa: params objeto no createTask cai no SQLite com o erro obscuro', doSqlite);
        // ADR-046 (teste real: objeto em 4 de 4 chamadas): o esquema passou a declarar `params` como objeto, que a
        // ferramenta grava como JSON. A chamada da produção, como veio, passa e cria o agendamento.
        assert(validateToolArgs(tool, DA_PRODUCAO) === null, 'a chamada da produção, com params objeto, passa na validação');
        const criado = await tool.execute(DA_PRODUCAO);
        assert(criado.success && /Agendamento criado/.test(criado.output), 'e o agendamento é criado', criado);
        const gravada = svc.listTasks('conversa-S506').find(t => t.label === DA_PRODUCAO.label);
        assert(!!gravada && JSON.parse(gravada.action_params).message === DA_PRODUCAO.params.message, 'params gravado como JSON, que o disparo lê', gravada?.action_params);

        // Texto em params (o que o esquema antigo pedia, e o teste real mandou solto: "Lembrete: pagar…") é recusado.
        const erro = validateToolArgs(tool, { ...DA_PRODUCAO, params: 'Lembrete: pagar o Mercado Pago' });
        assert(!!erro && /"params"/.test(erro) && /objeto/.test(erro) && /veio texto/.test(erro), 'a validação recusa params em texto, dizendo o esperado e o recebido', erro);
        assert(/Nada foi feito/.test(erro ?? ''), 'a recusa diz que nada foi feito', erro);
        const direto = await tool.execute({ ...DA_PRODUCAO, params: 'Lembrete: pagar o Mercado Pago' });
        assert(!direto.success && /precisa ser um objeto/.test(direto.error ?? ''), 'chamada direta à ferramenta, sem o despacho: texto também recusado', direto.error);
        const lista = await tool.execute({ ...DA_PRODUCAO, params: ['a'] });
        assert(!lista.success && /veio lista/.test(lista.error ?? ''), 'lista em params também recusada', lista.error);

        const idTexto = validateToolArgs(tool, { action: 'delete', task_id: '202612030900' });
        assert(!!idTexto && /"task_id"/.test(idTexto) && /número/.test(idTexto) && /veio texto/.test(idTexto), 'task_id em texto é recusado (o esquema pede número)', idTexto);
    }

    console.log('\nA regra');
    {
        const ferramenta = {
            parameters: {
                type: 'object',
                properties: {
                    texto: { type: 'string' }, numero: { type: 'number' }, inteiro: { type: 'integer' }, sim: { type: 'boolean' },
                    lista: { type: 'array' }, obj: { type: 'object' }, um_ou_outro: { type: ['string', 'number'] },
                    sem_tipo: {}, estranho: { type: 'document' },
                },
            },
        };
        const ok = { texto: 'a', numero: 1.5, inteiro: 3, sim: false, lista: [], obj: {}, um_ou_outro: 2, sem_tipo: { qualquer: 1 }, estranho: 'x' };
        assert(validateToolArgs(ferramenta, ok) === null, 'cada tipo certo passa', validateToolArgs(ferramenta, ok));
        assert(validateToolArgs(ferramenta, { numero: 7 }) === null, 'number aceita inteiro');
        assert(/"inteiro"/.test(validateToolArgs(ferramenta, { inteiro: 1.5 }) ?? ''), 'integer recusa número com fração');
        assert(/"sim"/.test(validateToolArgs(ferramenta, { sim: 'true' }) ?? ''), 'boolean recusa o texto "true"');
        assert(/"numero"/.test(validateToolArgs(ferramenta, { numero: '5' }) ?? ''), 'number recusa o texto "5"');
        assert(/"lista"/.test(validateToolArgs(ferramenta, { lista: {} }) ?? ''), 'array recusa objeto');
        assert(/"obj"/.test(validateToolArgs(ferramenta, { obj: [] }) ?? ''), 'object recusa lista');
        assert(/"texto"/.test(validateToolArgs(ferramenta, { texto: ['a'] }) ?? ''), 'string recusa lista (read.path chegou como lista na produção)');
        assert(validateToolArgs(ferramenta, { um_ou_outro: 'a' }) === null && /"um_ou_outro"/.test(validateToolArgs(ferramenta, { um_ou_outro: true }) ?? ''), 'lista de tipos: vale qualquer um deles, e só eles');
        assert(validateToolArgs(ferramenta, { texto: null, numero: undefined }) === null, 'null ou undefined num campo opcional conta como ausente');
        assert(validateToolArgs(ferramenta, { estranho: 42 }) === null, 'tipo fora dos seis do JSON Schema não é julgado');
        assert(validateToolArgs({ parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } }, { x: null })?.includes('obrigatório') === true,
            'null num campo obrigatório continua cobrado como ausente (S289)');
    }

    console.log('\nO que as produções mandam hoje continua passando (tipos levantados nos goals da VPS e do Windows, 30/11/2026)');
    {
        const { ExecCommandTool } = require('../../tools/exec_command');
        const { MemorySearchTool } = require('../../tools/memory_search');
        const { EditTool } = require('../../tools/edit_tool');
        const exec = { parameters: new ExecCommandTool({} as any).parameters };
        assert(validateToolArgs(exec, { command: 'echo oi', timeout: 600000, tolerancia_sem_atividade: 120 }) === null, 'exec_command: timeout e tolerância em número');
        const busca = new MemorySearchTool({} as any);
        assert(validateToolArgs(busca, { query: 'links', limit: 5 }) === null, 'memory_search: limit em número');
        const edit = { parameters: new EditTool({} as any).parameters };
        assert(validateToolArgs(edit, { path: 'a.txt', content: 'x', append: true }) === null, 'edit: append booleano');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S506 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
