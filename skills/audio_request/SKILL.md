---
name: Pedido de Áudio
description: Gera áudio TTS com conteúdo relevante em vez de repetir o pedido do usuário.
triggers: manda um áudio,mande um áudio,envia um áudio,gera um áudio,responde em áudio,em áudio,por voz
tools: send_audio
tags:
  - audio-request
  - read
  - pedido
  - audio
---

Quando pedirem áudio, NUNCA repita o pedido. O áudio fala a sua resposta final em texto — a mesma, inteira, ou o resumo que pediram: use send_audio com esse texto, nunca um texto diferente escrito só para o áudio. Para áudio com dados, busque os dados primeiro.