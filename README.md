# Loja IngressePartidas

Projeto final da disciplina **Desenvolvimento de Aplicações Distribuídas (UFC)**, na **Opção 1** do enunciado. A Loja IngressePartidas é uma aplicação web para divulgar partidas de futebol cearense e demonstrar a reserva e a emissão de ingressos digitais. O projeto usa a AWS para executar a aplicação, persistir dados e processar tarefas em segundo plano.

## Parte 1 — Descrição da aplicação

A loja atende **torcedores** que querem consultar partidas e reservar ingressos e **administradores** que gerenciam jogos, setores e pedidos. A vitrine permite filtrar partidas por estádio, consultar preços e disponibilidade e escolher um setor no mapa interativo.

- **Reserva e confirmação.** Após entrar na conta, o torcedor escolhe a quantidade de ingressos e tem dez minutos, por padrão, para confirmar o pedido. O estoque é reservado na hora e volta a ficar disponível em caso de cancelamento ou expiração. A compra é demonstrativa, sem cobrança.
- **Emissão de ingressos.** A confirmação dispara a geração de um PDF com QR code assinado. O titular acompanha o pedido e baixa o arquivo em **Meus ingressos**. Na AWS, o e-mail com o link do ingresso é enviado pelo SNS após o cliente confirmar a assinatura de e-mail.
- **Administração.** O painel permite cadastrar, editar e remover partidas, ajustar os preços e a disponibilidade de cada setor, enviar banners e consultar pedidos. A miniatura do banner é gerada em segundo plano.

### Arquitetura na AWS

```mermaid
flowchart LR
    Browser["Navegador"] --> ALB["Application Load Balancer"]

    subgraph ASG["Auto Scaling Group · 1 a 3 instâncias EC2"]
        API["Aplicação web e API Express"]
        Worker["Worker Node.js"]
    end

    ALB --> API
    API --> RDS[("Amazon RDS · PostgreSQL privado")]
    API -->|Grava o banner original| S3[("Amazon S3 · banners, miniaturas e PDFs")]
    API --> BannerTopic["SNS · tarefas de banner"]
    BannerTopic --> BannerQueue["SQS · banners"]
    BannerQueue --> Lambda["AWS Lambda · redimensionamento"]
    Lambda -->|Lê o original e grava a miniatura| S3
    Lambda -->|Atualiza o jogo| RDS

    API --> OrderTopic["SNS · pedidos confirmados"]
    OrderTopic --> TicketQueue["SQS · PDFs"]
    OrderTopic --> EmailQueue["SQS · notificações"]
    TicketQueue --> Worker
    EmailQueue --> Worker
    Worker -->|Grava os PDFs| S3
    Worker -->|Atualiza pedidos e libera reservas| RDS
    Worker --> EmailTopic["SNS · e-mail ao torcedor"]
```

## Parte 2 — Implementação e requisitos do enunciado

| Requisito da Opção 1 | Implementação no projeto |
| --- | --- |
| **Aplicação e SGBD em ambientes separados** | A **EC2** executa a aplicação web, a API Express e o worker como serviços `systemd`. O **Amazon RDS para PostgreSQL** substitui a VM do SGBD, conforme permitido no enunciado, e guarda jogos, setores, usuários, reservas e pedidos. As instâncias da aplicação compartilham o mesmo banco privado, com atualização transacional do estoque. [Terraform da infraestrutura](infra/main.tf) · [Esquema SQL](backend/schema.sql) |
| **Armazenamento de arquivos estáticos via SDK** | A aplicação usa o **AWS SDK para JavaScript v3** para acessar o **Amazon S3**. O bucket armazena os banners originais em `banners/raw/` e as miniaturas em `banners/processed/`. Os PDFs ficam no prefixo privado `tickets/`, com download por URL temporária. [Código de armazenamento](backend/src/lib/storage.js) |
| **Serviço serverless para uma tarefa da aplicação** | A **AWS Lambda** é acionada pela fila SQS de banners. Ela lê o original no S3, gera uma miniatura JPEG de **400 × 260 px** com Sharp, grava o resultado no bucket e atualiza o jogo no RDS. [Código da função](backend/banner-lambda.js) · [Configuração da função](infra/banner-lambda.tf) |

O **Application Load Balancer** encaminha as requisições às instâncias saudáveis. O grupo de **EC2 Auto Scaling** começa com uma instância e pode chegar a três. Alarmes do **CloudWatch** aumentam a capacidade quando a CPU média ultrapassa 70% ou reduzem quando fica abaixo de 25%, com avaliação em períodos de um minuto. O CloudWatch também reúne os logs da Lambda e as métricas do balanceador, das filas e do RDS.

O **SNS** distribui o evento `PEDIDO_CONFIRMADO` para duas filas **SQS**, uma de PDFs e outra de notificações. O worker consome as duas filas e libera reservas vencidas. Na AWS, a fila de banners tem a Lambda como consumidora. Tarefas que falham repetidamente podem seguir para uma fila de mensagens não processadas (DLQ).

### Tecnologias e estrutura

| Diretório | Conteúdo |
| --- | --- |
| [`frontend/`](frontend/) | Vitrine, checkout, área **Meus ingressos** e painel administrativo em HTML, CSS e JavaScript. |
| [`backend/`](backend/) | API em Node.js 22 e Express, autenticação JWT, acesso ao PostgreSQL com `pg`, manipulação de imagens com Sharp e emissão de ingressos com PDFKit e `qrcode`. Inclui o worker, a função Lambda e os testes. |
| [`infra/`](infra/) | Configuração Terraform, script de inicialização da EC2 e empacotamento da função Lambda. |

## Execução local

Use **Node.js 22** e npm. Na raiz do repositório, instale as dependências e inicie a API em um terminal.

```bash
cd backend
npm ci
export ADMIN_PASSWORD=arena-local
export JWT_SECRET=arena-dev-apenas-local
npm start
```

Em outro terminal, também a partir da raiz, inicie o worker com o mesmo segredo para processar banners, PDFs e notificações.

```bash
cd backend
export JWT_SECRET=arena-dev-apenas-local
npm run worker
```

Por padrão, o desenvolvimento local usa `backend/data/store.json` e uma fila em arquivo. O worker redimensiona os banners localmente e registra as notificações em `backend/data/outbox/`. Para usar PostgreSQL, execute `docker compose up -d` na raiz e exporte a variável abaixo **nos dois terminais antes de iniciar os processos**. O Compose sobe o PostgreSQL 16, e a API inicializa o esquema ao iniciar.

```bash
export DATABASE_URL=postgresql://postgres:postgrespassword@localhost:5432/stadiumdb
```

| Endereço local | Função |
| --- | --- |
| `http://localhost:3000/` | Vitrine e checkout. O checkout exige cadastro ou login. |
| `http://localhost:3000/meus-ingressos.html` | Pedidos e PDFs do torcedor autenticado. |
| `http://localhost:3000/admin.html` | Painel administrativo. Use a senha definida em `ADMIN_PASSWORD`. |
| `http://localhost:3000/health` | Resposta de saúde da API, usada pelo balanceador na AWS. |

Para rodar os testes da API, do worker e da função de banners, execute `npm test` em `backend/`.

## Implantação na AWS

Use Terraform 1.5 ou superior, AWS CLI autenticada, Node.js 22, npm, `zip` e uma VPC padrão com sub-redes em pelo menos duas zonas de disponibilidade. A EC2 precisa conseguir clonar o repositório indicado em `repo_url`.

1. Em `infra/`, copie `terraform.tfvars.example` para `terraform.tfvars` e configure `repo_url`, `db_password` e `admin_password`.
2. Ainda em `infra/`, empacote a Lambda e revise o plano antes de aplicar.

   ```bash
   bash build-banner-lambda.sh
   terraform init
   terraform validate
   terraform plan -out=arena.tfplan
   terraform apply arena.tfplan
   terraform output -raw application_url
   ```

3. Aguarde um destino saudável no balanceador e abra o endereço retornado. Use os mesmos caminhos da execução local com a URL do balanceador.

O guia de infraestrutura detalha as permissões e alternativas para o AWS Academy, a migração de uma implantação anterior e a remoção dos recursos ao término da demonstração. [Guia de implantação](infra/README.md)

## Parte 3 — Apresentação e demonstração

Os slides devem apresentar a aplicação e o público-alvo, as tecnologias e bibliotecas, a arquitetura e o uso da nuvem e as lições aprendidas. Para a demonstração, use uma implantação da aplicação na AWS.

1. **EC2 e balanceador.** Abra a loja pelo endereço de `terraform output -raw application_url` e mostre a instância saudável no grupo de destino do ALB.
2. **S3 e Lambda.** Em `/admin.html`, cadastre um jogo futuro com banner JPG ou PNG. Mostre o original em `banners/raw/`, a miniatura em `banners/processed/` e a execução associada ao ID do jogo no grupo de logs de `terraform output -raw banner_lambda_log_group`.
3. **RDS.** Em um cliente autorizado na VPC, consulte a linha do jogo na tabela `events` e mostre os campos `processing_status` e `thumbnail_url`. Confira a miniatura na vitrine.
4. **Fluxo do torcedor.** Entre com uma conta de teste, escolha um setor, confirme a reserva e baixe o PDF em **Meus ingressos**. Mostre a geração em segundo plano e o arquivo no prefixo privado `tickets/`.

[Passo a passo da demonstração na AWS](infra/README.md#demonstração-do-projeto-final)
