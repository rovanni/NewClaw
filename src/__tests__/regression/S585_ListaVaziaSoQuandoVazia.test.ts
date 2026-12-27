/**
 * TESTE DE REGRESSÃO — S585 (27/12/2026): o list_workspace só diz "(vazio)" quando a pasta está vazia
 *
 * Teste real em instância isolada com modelo local: o plano listou a pasta com um filtro que não casava com nenhum nome. A ferramenta
 * respondeu "(vazio)", com dois arquivos lá; o juiz da etapa e o planejador trataram isso como fato, e o objetivo terminou em falha.
 *
 * Reprova se voltar a acontecer:
 *   (a) filtro sem correspondência, pasta ilegível ou caminho de arquivo sair como "(vazio)";
 *   (b) a resposta não dizer o filtro usado nem mostrar o que existe.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ListWorkspaceTool } from '../../tools/list_workspace';

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string, extra?: unknown): void {
    if (cond) { passed++; console.log(`  ✅ ${msg}`); }
    else { failed++; console.error(`  ❌ FALHOU: ${msg}`, extra !== undefined ? JSON.stringify(extra) : ''); }
}

async function main(): Promise<void> {
    const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 's585-'));
    process.env.WORKSPACE_DIR = raiz;
    fs.writeFileSync(path.join(raiz, 'biblioteca.txt'), 'x');
    fs.mkdirSync(path.join(raiz, 'docs', 'vazia'), { recursive: true });
    fs.writeFileSync(path.join(raiz, 'docs', 'museu.txt'), 'x');
    const lista = async (args: Record<string, unknown>) => new ListWorkspaceTool().execute(args);
    const readdir = fs.readdirSync;
    try {
        console.log('\n=== S585-1 — filtro que não casa com nada ===');
        for (const pattern of ['library.txt', '*.txt']) {
            const r = await lista({ pattern });
            assert(r.success && !r.output.includes('(vazio)') && r.output.includes(`Nenhum nome contém "${pattern}"`), `"${pattern}": diz que o filtro não achou, nunca que a pasta está vazia`, r);
            assert(r.output.includes('biblioteca.txt') && r.output.includes('museu.txt'), `"${pattern}": mostra o que existe`, r.output);
        }

        console.log('\n=== S585-2 — o que já funcionava ===');
        const achou = await lista({ pattern: 'MUSEU' });
        assert(achou.output.includes('museu.txt') && !achou.output.includes('biblioteca.txt') && !achou.output.includes('Nenhum nome'), 'filtro que casa: só o que casa', achou.output);
        const tudo = await lista({});
        assert(tudo.output.includes('biblioteca.txt') && !tudo.output.includes('Nenhum nome') && !tudo.output.includes('Não foi possível'), 'sem filtro: a lista, sem aviso', tudo.output);
        for (const pattern of [undefined, 'x']) {
            const vazia = await lista({ path: 'docs/vazia', pattern });
            assert(vazia.output.includes('(vazio)') && !vazia.output.includes('Nenhum nome'), `pasta vazia de verdade segue "(vazio)" (filtro: ${pattern ?? 'nenhum'})`, vazia.output);
        }

        console.log('\n=== S585-3 — caminho de arquivo e pasta que não se lê ===');
        const arquivo = await lista({ path: 'biblioteca.txt' });
        assert(!arquivo.success && /é um arquivo, não uma pasta/.test(arquivo.error ?? ''), 'caminho de arquivo: diz que é arquivo', arquivo);
        // Permissão negada não se cria igual nos dois sistemas: a recusa vem do próprio fs.
        const negada = (alvo: string) => { (fs as { readdirSync: unknown }).readdirSync = (d: string, o: unknown) => {
            if (path.basename(String(d)) === alvo) throw Object.assign(new Error('negado'), { code: 'EACCES' });
            return (readdir as (d: string, o: unknown) => unknown)(d, o);
        }; };
        negada('docs');
        for (const pattern of [undefined, 'library.txt']) {
            const r = await lista({ pattern });
            assert(r.output.includes('biblioteca.txt') && r.output.split('EACCES').length === 2, `subpasta ilegível: dita uma vez, com o motivo (filtro: ${pattern ?? 'nenhum'})`, r.output);
        }
        const toda = await lista({ path: 'docs' });
        assert(!toda.output.includes('(vazio)') && /Não foi possível ler: .*docs \(EACCES\)/.test(toda.output), 'pasta ilegível: nunca "(vazio)"', toda.output);
    } finally {
        (fs as { readdirSync: unknown }).readdirSync = readdir;
        fs.rmSync(raiz, { recursive: true, force: true });
    }
    console.log(`\nS585 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('S585 erro inesperado:', err); process.exit(1); });
