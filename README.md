# Detector de Golpes — versão pública para clientes

Aplicativo web completo e implantável: página de venda, cadastro/login, análise de risco com saldo no servidor e VIP ativado automaticamente após a confirmação do pagamento na InfinitePay.

- **Free:** 10 links/mensagens, 5 contatos, 5 capturas de tela.
- **VIP:** R$ 14,90 por 30 dias, com 100 links, 100 contatos e 100 capturas.
- Indicadores de saldo sempre visíveis; ao zerar um tipo, ele bloqueia e aparece o botão de ativar o VIP / ativar novamente.
- Node.js **sem dependências externas** (Node 18+; recomendado 22/24). Sobe em Render, Railway, VPS ou qualquer lugar que rode Node ou Docker.

## Como o pagamento se confirma sozinho

1. Cliente logado toca em **Ativar o VIP**.
2. O servidor cria um pedido próprio e pede um link ao Checkout Integrado da InfinitePay (`POST https://api.checkout.infinitepay.io/links`, handle `arantedev`, item de 1490 centavos, `order_nsu`, `redirect_url` e `webhook_url`).
3. Cliente paga no Pix ou cartão na página da InfinitePay e volta para `/pagamento/retorno`.
4. A InfinitePay avisa nosso servidor pelo webhook (`/api/webhooks/infinitepay`).
5. **Antes de ativar qualquer coisa**, o servidor confirma direto na InfinitePay (`POST /payment_check` com handle, `order_nsu`, `transaction_nsu` e `slug`). O VIP só ativa se a resposta trouxer `paid: true` **e** o valor for R$ 14,90. Aviso falso, pagamento não feito ou valor errado não ativam nada. Webhook repetido também não recarrega de novo (pedido já pago é ignorado).
6. Confirmado: saldo vira 100/100/100 por 30 dias na conta do cliente. Ao expirar, volta ao Free com saldo novo.

> O link de pagamento manual criado no app da InfinitePay **não** serve para isso: ele não avisa o servidor nem identifica o cliente. Quem faz a confirmação automática é o Checkout Integrado acima.

## Rodar localmente

```bash
cd app-publico
PUBLIC_URL=http://localhost:3000 SESSION_SECRET=um-segredo-local-qualquer npm start
# abra http://localhost:3000
```

Testes (sobem um mock da InfinitePay; nenhum pagamento real, nenhuma credencial real):

```bash
npm test
```

Os testes cobrem: cadastro e saldo inicial 10/5/5, análise consumindo o crédito certo (link/contato/captura), bloqueio ao zerar, criação do checkout com handle e 1490 centavos, webhook com `paid: false` **sem** ativar, webhook com `paid: true` ativando 100/100/100 por 30 dias, webhook duplicado sem recarregar, valor errado sem ativar, histórico/denúncias por conta e expiração do VIP voltando ao Free.

## Implantação pública — passo a passo

### 1. Habilitar o Checkout Integrado na InfinitePay
No app ou na Conta Web da InfinitePay, abra **Configurações do Checkout** e ligue **Habilitar checkout integrado**. Sem isso, a API recusa criar links. A chave de API (`inchk_...`) só é necessária para opções avançadas (validade do link, pagamento único, desconto no Pix); para o fluxo básico, handle + webhook + `payment_check` bastam. Se gerar a chave, guarde **só** na variável de ambiente da hospedagem — nunca no código, nunca no chat.

### 2. Escolher onde hospedar
Qualquer uma destas funciona; o app é um processo Node só:

- **Render** (web service): build vazio, start `npm start`. Para o banco JSON sobreviver a reinícios, adicione um **Persistent Disk** e aponte `DATA_FILE` para dentro dele (ex.: `/data/db.json`).
- **Railway**: deploy da pasta, start `npm start`, adicione um **Volume** e `DATA_FILE` dentro dele.
- **VPS** (ex.: máquina sua com Docker): `docker build -t detector .` e `docker run -d -p 3000:3000 -v detector-data:/data --env-file .env detector`, com um proxy HTTPS na frente (Caddy ou Nginx + Let's Encrypt).

HTTPS é obrigatório em produção: a InfinitePay precisa alcançar seu webhook e o cookie de sessão ganha a marca `Secure` quando `PUBLIC_URL` começa com `https://`.

### 3. Variáveis de ambiente
Veja `.env.example`. As essenciais:

| Variável | Valor |
|---|---|
| `PUBLIC_URL` | URL pública final, sem barra no fim. Ex.: `https://detector.seudominio.com.br` |
| `INFINITEPAY_HANDLE` | `arantedev` |
| `INFINITEPAY_API_KEY` | opcional, só opções avançadas |
| `SESSION_SECRET` | segredo longo e aleatório, só seu |
| `PORT` | a hospedagem costuma definir sozinha |
| `DATA_FILE` | caminho do banco JSON em disco persistente |

A URL de webhook que a InfinitePay vai chamar é montada automaticamente: **`{PUBLIC_URL}/api/webhooks/infinitepay`**. Não precisa cadastrar em nenhum painel: ela vai em cada link criado.

### 4. Domínio
Aponte o domínio (ou subdomínio) para a hospedagem e só então fixe `PUBLIC_URL` com ele. Se trocar o domínio depois, atualize `PUBLIC_URL` e reinicie — links de checkout antigos continuam apontando para o endereço antigo.

### 5. Testar a compra real de R$ 14,90
1. Abra o app publicado, crie uma conta de teste sua.
2. Gaste os links do Free (ou vá direto) e toque em **Ativar o VIP**.
3. Confira se o checkout da InfinitePay abre com **R$ 14,90**, descrição "Detector de Golpes VIP mensal" e recebendo para a sua conta.
4. Pague de verdade (Pix ou cartão) — é a única forma de validar ponta a ponta; depois você pode se reembolsar/estornar pela InfinitePay se quiser.
5. Confira: volta para a tela "VIP ativado", saldo 100/100/100, validade de 30 dias.
6. Confira na InfinitePay, em **Suas vendas** (filtro Checkout integrado), se a venda aparece.
7. Teste também o caminho triste: abrir o checkout e **não** pagar — o plano tem que continuar Free.

## Banco de dados: limitação atual e caminho para Postgres

Hoje as contas, sessões, pedidos, histórico e denúncias ficam num **arquivo JSON** (`DATA_FILE`), com escrita atômica. Isso é suficiente para começar e validar vendas, com duas limitações claras:

- **Uma instância só:** não rode duas cópias do app ao mesmo tempo apontando para o mesmo arquivo.
- **Disco persistente obrigatório:** sem volume/disco, cada reinício da hospedagem apaga contas e saldos. Faça backup do arquivo.

Quando o volume de clientes crescer, migre para **Postgres**: crie tabelas `users`, `sessions`, `orders`, `analyses`, `reports` com os mesmos campos usados em `server.js` e troque as funções `loadDb`/`saveDb` e os acessos a `db.*` por consultas SQL. O restante (regras de saldo, análise, checkout, webhook) não muda.

## Estrutura

```
server.js            servidor completo (contas, saldo, análise, checkout, webhook)
public/index.html    página de venda + aplicativo (pt-BR, mobile-first)
public/styles.css
public/app.js
test/run-tests.js    testes locais com mock da InfinitePay
Dockerfile
.env.example
```

## Segurança e honestidade do produto

- Senha guardada com hash `scrypt` + sal; sessão por cookie `httpOnly` assinado.
- Nenhum dado de cartão passa pelo nosso servidor: pagamento é na página da InfinitePay.
- A captura de tela não é enviada nem guardada no servidor (só o nome do arquivo no histórico); a análise usa o texto colado pelo cliente. Leitura automática da imagem (OCR) é uma melhoria futura — não prometa isso ao cliente ainda.
- A nota de risco é estimativa de prevenção, não prova de crime. Denúncias são pessoais (por conta) nesta versão; base compartilhada exige moderação e direito de contestação antes de publicar qualquer identificador.
- Sem renovação automática: o VIP vale 30 dias por pagamento; acabou o saldo ou o prazo, o cliente ativa de novo pelo mesmo botão.
