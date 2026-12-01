# Ativar cupons e Pontos Eclipse

Esta alteração está na branch `feature/cupons-fidelidade`. Ela não foi mesclada na branch principal.

## 1. Atualizar o banco Supabase

1. Abra o projeto Supabase usado pela Eclipse Store.
2. Entre em **SQL Editor** e crie uma nova consulta.
3. Abra o arquivo `supabase/cupons_fidelidade.sql` nesta branch.
4. Copie todo o conteúdo, cole no SQL Editor e clique em **Run**.
5. Confira se o resultado terminou sem erros.

O script cria a tabela de cupons e o extrato de pontos, adiciona os campos necessários aos pedidos e instala as funções de validação, resgate e contabilização. Ele não apaga pedidos, clientes nem produtos.

## 2. Publicação de teste

1. Aguarde a Vercel gerar um Preview Deployment da branch `feature/cupons-fidelidade`, caso a integração GitHub–Vercel esteja ativa.
2. Teste no endereço de Preview, não na loja de produção.
3. Entre com uma conta administradora e abra a aba **Cupons**.
4. Crie um cupom de teste, por exemplo `TESTE10`, com 10% de desconto e sem limite de usos.
5. Em uma conta de cliente de teste, coloque um produto no carrinho e confira se o cupom calcula o desconto.
6. Confira o saldo e o extrato em **Pontos**. Para validar o crédito automático, use primeiro as credenciais de teste do Mercado Pago. Qualquer teste com dinheiro real ou autorização na conta de pagamento deve ser feito pelo titular adulto responsável.

## 3. Regras

- R$ 1,00 efetivamente pago gera 1 ponto.
- 100 pontos podem ser resgatados por R$ 5,00.
- O resgate aceita múltiplos de 100 pontos.
- Pontos só são concedidos depois da confirmação do pagamento pelo webhook.
- Pontos resgatados são devolvidos quando o pedido pendente é cancelado ou expira.
- Em caso de reembolso, os pontos ganhos são estornados e os pontos resgatados são devolvidos.
- O servidor valida saldo, cupom, limites e preços. O navegador não decide o desconto final.

## 4. Antes de publicar em produção

Não mescle esta branch na principal até:
- o SQL ter sido executado sem erros;
- o Preview funcionar no celular e no computador;
- os cupons válidos, inválidos, expirados e esgotados terem sido testados;
- o resgate e a devolução de pontos terem sido verificados;
- um pagamento de teste ter sido confirmado pelo webhook.

Nunca coloque Access Token, segredo do webhook ou chave service_role no código do navegador nem em mensagens.
