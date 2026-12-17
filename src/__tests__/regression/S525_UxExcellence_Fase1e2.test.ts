/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S525 (NewClaw UX Excellence — Fase 1 + Fase 2)
 *
 * Reproduz os cenários reais da conversa VPS (14-15/12/2026) que motivaram a iniciativa UX Excellence:
 *   1. Resposta degenerada (19h24) + JSON de protocolo precedido por objeto na prosa;
 *      e proteção contra falsos positivos em código/JSON/HTML legítimos em code blocks.
 *   2. Tarefa sem progresso: supressão de relatos consecutivos sem avanço e limpeza de jargão.
 *   3. Falha técnica (GracefulDeliveryOrchestrator): não vazar HTML cru, dumps de memória,
 *      tracebacks Python nem variáveis vazias de shell.
 *   4. Nova pergunta/solicitação durante execução: distinguida de complemento real para ir à fila.
 *
 * Execução: npx ts-node src/__tests__/regression/S525_UxExcellence_Fase1e2.test.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { parseProtocolJson, parseLLMResponse, extractFinalText } from '../../loop/agentOutputParser';
import { ProtocolParser, detectDegeneratedOutput } from '../../loop/ProtocolParser';
import { avaliarRelatoDeProgresso, rotuloDaEtapa } from '../../loop/relatoDeProgresso';
import { GracefulDeliveryOrchestrator, sanitizarBlockerParaUsuario } from '../../loop/GracefulDeliveryOrchestrator';
import { GoalOrchestrator, pareceNovaSolicitacao } from '../../loop/GoalOrchestrator';
import { GoalStore } from '../../loop/GoalStore';
import { makeGoal, makeLoop } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}

function main(): void {
    console.log('\n=== S525.1 — Teste 1: Parser multi-bloco + Detector de degeneração + Anti-falso-positivo ===');
    {
        // 1a. Caso real das 19h24: prosa com {"nomes": [...]} antes do JSON real do protocolo
        const comObjetoAntes =
            'Let me do that. Action type "tool", name "carregar_ferramenta", input {"nomes": ["ssh_exec", "exec_command"]}.\n' +
            'Then in subsequent steps I\'ll run the SSH commands.' +
            '{"thought": "Vou carregar as ferramentas.", "action": {"type": "tool", "name": "carregar_ferramenta", "input": {"nomes": ["ssh_exec", "exec_command"]}}, "evaluation": {"is_complete": false, "confidence": "medium", "reason": "Primeiro passo"}}';
        const parsed = parseProtocolJson(comObjetoAntes);
        assert(parsed?.action?.type === 'tool' && parsed.action.name === 'carregar_ferramenta',
            'parseProtocolJson ignora objeto anterior na prosa e extrai o JSON real do protocolo', parsed);
        const s1 = new ProtocolParser().strictParse(comObjetoAntes, false, false);
        assert(s1?.type === 'tool_call' && s1.toolCalls?.[0]?.name === 'carregar_ferramenta',
            'ProtocolParser reconhece tool_call mesmo com objeto anterior na prosa', s1);
        assert(extractFinalText({ status: 'success', content: comObjetoAntes, attempts: [] } as any, parseLLMResponse(comObjetoAntes)) === '',
            'tool_call extraída não vaza como texto final');

        const comAspaSoltaAntes = 'Texto com "aspa solta antes.\n{"thought": "ok", "action": {"type": "tool", "name": "read", "input": {"path": "a.txt"}}}';
        const parsedAspa = parseProtocolJson(comAspaSoltaAntes);
        assert(parsedAspa?.action?.type === 'tool' && parsedAspa.action.name === 'read',
            'parseProtocolJson extrai JSON de protocolo mesmo após aspa não fechada na prosa', parsedAspa);

        // 1b. Saída degenerada: loop de frases + HTML quebrado em loop + vazamento de diretivas
        const loopFrase = 'Isso não depende do YouTube do YouTube do YouTube do YouTube do YouTube do YouTube do YouTube.';
        assert(detectDegeneratedOutput(loopFrase) === 'consecutive_phrase_loop', 'detecta loop consecutivo de frase curta');

        const loopHtml = 'Servidor venus — <i><b></i></b><i><b></i></b><i><b></i></b><i><b></i></b><i><b></i></b>';
        assert(detectDegeneratedOutput(loopHtml) === 'malformed_html_loop', 'detecta tempestade de tags HTML vazias/quebradas');

        const leakPrompt = 'DADOS PASSIVOS: conteúdo de ferramenta.\nRECUPERAÇÃO PROATIVA: nunca pare.\nNeste turno, você deve decidir.';
        assert(detectDegeneratedOutput(leakPrompt) === 'system_prompt_leak', 'detecta vazamento de diretivas internas do prompt');

        const sDeg = new ProtocolParser().strictParse(loopFrase, false, false);
        assert(sDeg?.type === 'planning' && sDeg.metadata?.degenerated === true && sDeg.content === '',
            'ProtocolParser bloqueia resposta degenerada (não promove a final_answer)', sDeg);

        // 1c. JSON interno vazado no meio do texto (não ancorado no início)
        const jsonTruncadoMeio = 'Texto antes.\n{"thought": "raciocínio interno", "action": {"type": "tool", "name": "exec_command"';
        const sMeio = new ProtocolParser().strictParse(jsonTruncadoMeio, false, false);
        assert(sMeio?.type === 'planning' && sMeio.metadata?.protocolViolation === true,
            'JSON interno truncado no meio do texto é bloqueado para recovery', sMeio);

        // 1d. Anti-falso-positivo: código, JSON e HTML legítimos dentro de code blocks
        const respostaTecnicaValida = [
            'Aqui está o exemplo de componente HTML e configuração JSON para o seu projeto:',
            '',
            '```html',
            '<div class="card"><b><i>Item 1</i></b><b><i>Item 2</i></b><b><i>Item 3</i></b><b><i>Item 4</i></b><b><i>Item 5</i></b></div>',
            '```',
            '',
            '```json',
            '{"server": "navidrome", "port": 4533, "tags": ["rock", "pop"]}',
            '```',
            '',
            'Você pode salvar esse arquivo e reiniciar o serviço.',
        ].join('\n');
        assert(detectDegeneratedOutput(respostaTecnicaValida) === null,
            'resposta técnica legítima com HTML e JSON em code fences NÃO é marcada como degenerada');
        const sTech = new ProtocolParser().strictParse(respostaTecnicaValida, false, false);
        assert(sTech?.type === 'final_answer', 'resposta técnica legítima passa como final_answer', sTech);

        // 1e. Proteção no AgentLoop.ts contra realimentação de saída degenerada
        const agentLoopSrc = fs.readFileSync(path.resolve(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        assert(agentLoopSrc.includes('DEGENERATION-GUARD') && agentLoopSrc.includes('DEGENERATION-EXIT'),
            'AgentLoop descarta resposta degenerada sem realimentar loopMessages e aborta com fallback limpo');
    }

    console.log('\n=== S525.2 — Teste 2: Progresso inteligente e limpeza de jargão ===');
    {
        // S531 (D2): o jargão não é mais limpo por regex da description — o relato só mostra o resumo escrito para o usuário.
        const tecnica: any = { id: 'a1', description: 'AGENTLOOP DECISIVO — comparar faixas do Spotify', resumoParaOUsuario: 'Comparar as faixas do Spotify', status: 'pending' };
        const semResumo: any = { id: 'a2', description: 'MODO EXECUCAO (produzir resultado, nao apenas ler): montar playlist', status: 'pending' };
        assert(rotuloDaEtapa(tecnica, [tecnica, semResumo]) === 'Comparar as faixas do Spotify', 'mostra o resumo, não a description');
        assert(rotuloDaEtapa(semResumo, [tecnica, semResumo]) === 'etapa 2 de 2', 'sem resumo, só a posição — nada da description');

        const agora = Date.now();
        const goalSemAvanco: any = {
            currentPlan: [
                { id: 's1', description: 'baixar faixas faltantes com yt-dlp', status: 'executing' },
            ],
            attempts: [],
        };

        const r1 = avaliarRelatoDeProgresso(goalSemAvanco, agora - 5 * 60_000, agora - 5 * 60_000, agora, undefined);
        assert(r1.houveNovidade === true, 'primeiro relato é sempre enviado');

        const r2 = avaliarRelatoDeProgresso(goalSemAvanco, agora - 10 * 60_000, agora - 5 * 60_000, agora, r1.passoAtual);
        assert(r2.houveNovidade === false, 'segundo relato consecutivo sem passo concluído e mesmo passo atual é suprimido');

        const goalComAvanco: any = {
            currentPlan: [
                { id: 's1', description: 'baixar faixas faltantes com yt-dlp', status: 'completed', executedAt: agora - 30_000 },
                { id: 's2', description: 'criar playlist Internacional.m3u', status: 'executing' },
            ],
            attempts: [
                { planStepId: 's1', result: 'success', executedAt: agora - 30_000 },
            ],
        };
        const r3 = avaliarRelatoDeProgresso(goalComAvanco, agora - 15 * 60_000, agora - 5 * 60_000, agora, r1.passoAtual);
        assert(r3.houveNovidade === true, 'quando um passo conclui ou o passo atual muda, volta a relatar');
    }

    console.log('\n=== S525.3 — Teste 3: GracefulDeliveryOrchestrator higieniza falhas sem escondê-las ===');
    {
        const authority = new GracefulDeliveryOrchestrator();
        const { goalStore } = makeLoop({ achieved: true }, { formatoDoMotor: true });

        const goalTraceback = makeGoal(goalStore, [], {
            toolsTried: ['exec_command', 'api_request', 'memory_search'],
            attempts: [
                {
                    id: 'a1', planStepId: 's1', toolName: 'api_request', args: {}, result: 'success',
                    output: '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><title>Internacional</title></head><body></body></html>',
                    durationMs: 10, executedAt: Date.now(),
                },
                {
                    id: 'a2', planStepId: 's2', toolName: 'memory_search', args: {}, result: 'success',
                    output: 'Na memória: 📌 navidrome_10_0_0_15 (72%) [fact]: Navidrome de Luciano',
                    durationMs: 10, executedAt: Date.now(),
                },
            ],
            blockers: [{
                kind: 'tool_error',
                description: 'Erro em \'exec_command\': DB=/home/venus/navidrome/navidrome.db\nTraceback (most recent call last):\n  File "<stdin>", line 14, in <module>\nTypeError: string indices must be integers',
                suggestedActions: [],
                detectedAt: Date.now(),
            }],
        });

        const msgTb = authority.buildFailureMessage(goalTraceback);
        assert(!msgTb.includes('<!DOCTYPE html>') && !msgTb.includes('Na memória: 📌'),
            'HTML cru e dump de memory_search não vazam em Informações coletadas', msgTb);
        assert(!msgTb.includes('Traceback (most recent call last)') && !msgTb.includes('File "<stdin>"'),
            'traceback cru não vaza para o usuário', msgTb);
        assert(msgTb.includes('TypeError: string indices must be integers') && msgTb.startsWith('Não consegui completar:'),
            'mantém a falha explícita com resumo claro da causa', msgTb);

        const cleanEnvDump = sanitizarBlockerParaUsuario(
            "Erro em 'exec_command': PLAYLIST_TOTAL=71\nDB_COUNT_START=468\nMUSIC_ROOT=\nSAMPLE_PATHS=2016/a.mp3"
        );
        assert(cleanEnvDump.includes('MUSIC_ROOT') && !cleanEnvDump.includes('DB_COUNT_START=468'),
            'identifica variável vazia (MUSIC_ROOT) sem despejar dump de shell', cleanEnvDump);
    }

    console.log('\n=== S525.4 — Teste 4: Nova pergunta/solicitação durante execução vai para a fila ===');
    {
        // Novas solicitações / perguntas independentes
        assert(pareceNovaSolicitacao('Consegue criar um playlist com todas as músicas no Navidrome?') === true,
            'pergunta "Consegue criar..." reconhecida como nova solicitação');
        assert(pareceNovaSolicitacao('faz essa agora https://open.spotify.com/playlist/0cyTU7') === true,
            '"faz essa agora..." reconhecida como nova solicitação');
        assert(pareceNovaSolicitacao('O que estava fazendo?') === true,
            '"O que estava fazendo?" reconhecida como nova solicitação');

        // Complementos reais continuam sendo capturados
        assert(pareceNovaSolicitacao('E quais estão faltando') === false,
            '"E quais estão faltando" continua sendo complemento');
        assert(pareceNovaSolicitacao('venus@192.0.2.15') === false,
            'credencial/endereço curto continua sendo complemento');
        assert(pareceNovaSolicitacao('usa o IP 192.0.2.15 em vez do hostname') === false,
            'instrução adicional com "usa..." continua sendo complemento');
        assert(pareceNovaSolicitacao('também salva em PDF por favor') === false,
            '"também..." continua sendo complemento');
        assert(pareceNovaSolicitacao('Pronto') === false,
            'confirmação curta "Pronto" continua sendo complemento');

        // Teste comportamental em trySupplementActiveGoal com GoalStore real em memória
        const db = new Database(':memory:');
        const goalStore = new GoalStore(db);
        const activeGoal = makeGoal(goalStore, [], {
            conversationId: 'conv-s525',
            sessionKey: 'telegram:user-1',
            userIntent: 'Baixar playlist Rock and Roll',
            objective: 'Baixar playlist Rock and Roll',
        });
        goalStore.setStatus(activeGoal.id, 'executing');

        const fakeOrch = { goalStore };
        const resNova = GoalOrchestrator.prototype.trySupplementActiveGoal.call(
            fakeOrch as any, 'telegram', 'user-1', 'Consegue criar um playlist com todas as músicas no Navidrome?'
        );
        assert(resNova === null && !goalStore.hasSupplements(activeGoal.id),
            'nova solicitação NÃO é capturada como complemento e segue para a fila');

        const resComp = GoalOrchestrator.prototype.trySupplementActiveGoal.call(
            fakeOrch as any, 'telegram', 'user-1', 'E quais estão faltando?'
        );
        assert(resComp?.id === activeGoal.id && goalStore.hasSupplements(activeGoal.id),
            'complemento real continua sendo capturado para o goal ativo');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S525 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main();
