# WING Retorno: mixer pessoal de in-ear para Behringer WING

App instalável para **Android, iPhone/iPad, Windows e Mac**. Cada aparelho conversa **direto com a WING** pelo Wi-Fi do roteador ligado à mesa. Não usa servidor, nuvem nem internet.

```
WING ──cabo de rede── Roteador Wi-Fi ── celulares / tablets / computadores (app instalado)
```

## Como instalar (sem computador)

Os instaladores são gerados automaticamente pelo GitHub (`.github/workflows/build.yml`).
A cada atualização da branch `main`, a página **Releases** do repositório recebe:

| Aparelho | Arquivo | Como instalar |
|---|---|---|
| Android | `WING-Retorno-Android.apk` | Baixe no celular, toque no arquivo e permita "instalar apps desconhecidos". Pode ser repassado pelo WhatsApp. |
| Windows | `WING Retorno Setup x.x.x.exe` | Execute. Se aparecer o aviso azul do Windows, toque em "Mais informações" → "Executar assim mesmo". |
| Mac | `WING Retorno-x.x.x.dmg` | Arraste o app para Aplicativos. Na 1ª vez: Ajustes do Sistema → Privacidade e Segurança → "Abrir mesmo assim". |
| iPhone/iPad | — | Requer uma conta Apple Developer (paga, anual) e distribuição pelo TestFlight. O GitHub já compila o projeto iOS para conferir o código. |

## Primeiro uso

1. Ligue a WING ao roteador pelo cabo de rede e conecte o aparelho ao mesmo Wi-Fi.
2. Abra o app → **Procurar WING na rede**. Se ela não aparecer, digite o IP da mesa (fica em **Setup → Network** na WING).
3. Escolha o seu bus. Nas próximas vezes o app já abre direto no seu retorno.
4. Para testar sem a mesa, use **Modo simulador**.

> **iPhone/iPad:** na primeira conexão, o iOS pergunta se o app pode acessar a **Rede Local**. Responda **Permitir**.
> A procura automática usa broadcast, que a Apple só libera mediante pedido do desenvolvedor (entitlement `com.apple.developer.networking.multicast`). Até lá, use o IP manual.

## Recursos

- Os 16 buses com nomes e cores reais da mesa.
- **Trava por PIN:** prende o aparelho a um bus e impede trocar de bus ou de console.
- **Isolamento do PA:** o app só escreve nos envios (nível, ON, pan) e no master/mute do bus. MAIN, MTX, ganho e roteamento ficam bloqueados no código (`src/core/paths.js`) e há testes para isso.
- **Abas:** Ativos, Todos, Vozes, Instrumentos, Aux/FX e grupos "More Me" (um fader mestre move vários canais).
- **ME:** até 2 canais fixos à esquerda.
- **FINE:** ajuste 5× mais preciso.
- **Fader relativo:** tocar no fader não faz o volume pular.
- **Master do fone:** fader, mute, medidor L/R com CLIP, TRIM, MONO/STEREO e COMP.
- **Cenas salvas no aparelho** (ex.: "Ensaio", "Culto Domingo").
- **Tela sempre acesa** (nativo em todas as plataformas).
- **Reconexão automática** e throttling (no máximo ~60 envios/s por controle).

## Estrutura

| Pasta | O que é |
|---|---|
| `src/` | Interface + núcleo (JS puro, sem build) |
| `src/core/engine.js` | Motor: descoberta, OSC, keep-alive, reconexão, estado, trava, isolamento |
| `src/core/paths.js` | **Mapa único de endereços da WING**. Ajuste aqui se algo não sincronizar |
| `src/core/sim.js` | Simulador de WING Rack (40 canais, 8 aux, 16 buses) |
| `src/transports/` | Rede: nativa (Android/iOS), Electron (computador), memória (simulador) |
| `plugins/wing-udp/` | Plugin nativo de UDP (Java para Android, Swift para iOS) |
| `electron/` | App de computador |
| `test/` | Testes: `npm test` |

## Com computador (opcional, para desenvolvedores)

```bash
npm install
npm test            # testes do motor (simulador em memória e UDP real)
npm run preview     # abre no navegador (só modo simulador)
npm run desktop     # app de computador
npm run android     # abre no Android Studio (depois de: npx cap add android)
npm run ios         # abre no Xcode (depois de: npx cap add ios)
```

## Conferir na mesa real

Não foi testado numa WING física. Se algo não aparecer ou não responder, os pontos a conferir estão em `src/core/paths.js` e no topo de `src/core/engine.js`:

- assinatura de mudanças `/*S`;
- PRE/POST (`/send/B/mode`);
- largura do bus (`/bus/B/wid`);
- TRIM;
- COMP.

**Medidores:** com a mesa real ainda não aparecem (a WING mede por um canal binário próprio); no simulador funcionam.
**Limite de aparelhos simultâneos:** depende da WING; teste com a banda inteira conectada.
