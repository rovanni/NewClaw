# Tratamento de Defeitos

**Status:** ativa desde 25/12/2026, por decisão da operadora (Regra 13 do `AGENTS.md`).
**Escopo:** toda pessoa ou agente que trabalha no NewClaw, em correção, teste, revisão, auditoria ou desenvolvimento.

## A diretriz

1. Todo defeito encontrado deve ser investigado. Não importa se é Critical, High, Medium ou Low.
2. Toda causa raiz identificada deve ser corrigida. Não basta esconder o sintoma.
3. Nenhum problema conhecido deve ser transferido para uma etapa futura sem necessidade técnica justificada e plano de resolução.
4. Problemas em componentes compartilhados devem ser corrigidos na origem, não contornados individualmente.
5. Testes precisam comprovar a correção, incluindo regressão e cenários de falha.
6. Achados de auditoria precisam de resolução e revisão independente.
7. Nenhum teste ignorado, falha ou cenário não executado pode ser apresentado como aprovado.
8. Toda alteração deve preservar as evidências e a rastreabilidade.

## Como aplicar

- **Adiar (3)** exige, por escrito, no PR ou na ADR: o motivo técnico, o que falta fazer, quem decide e quando se retoma. Falta de
  tempo, gravidade baixa e "já existia antes" não são motivos. Se a correção depende de uma decisão da operadora, a pergunta é
  feita na hora, com as opções.
- **Defeito fora do assunto do PR** também é tratado: em PR próprio, para o histórico dizer o que cada mudança corrigiu.
- **Achado que se mostra errado** é encerrado com a evidência que o desmente, nunca em silêncio.
- **O teste (5)** reprova o código sem a correção. Teste que passa com e sem ela não comprova nada.
- **Revisão independente (6)** é feita por quem não escreveu a correção e parte do diff e do achado original, não do resumo de
  quem corrigiu.
- **O relato (7)** separa o que passou, o que falhou, o que foi ignorado e por quê, e o que não foi executado. "Testes afetados"
  não é "suíte completa", e modelo simulado não é modelo real.
- **Evidência (8):** log, saída de comando, caso reproduzido ou medição citados no PR, no teste ou na ADR, com data. Dado pessoal,
  endereço real e segredo nunca entram (Regra 4 do `AGENTS.md`).

## Relação com as outras normas

Completa a Regra 2 do `AGENTS.md` (corrigir em função do objetivo) e a Regra 10 (campanha única): o item 5 daquela regra, que
manda registrar o que está fora do escopo, passa a exigir também o destino do problema registrado. Não autoriza misturar assuntos
num PR nem mudar a arquitetura sem as cinco fases de `docs/DIRETRIZ_ARQUITETURA_2026-07-13.md`.
