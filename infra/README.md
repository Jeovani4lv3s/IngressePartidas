# Infraestrutura em Nuvem AWS - Plataforma IngressePartidas

Infraestrutura com **Terraform** para o **projeto final (Opção 1)** de Desenvolvimento de Software para Nuvem (UFC), baseada no Trabalho Prático 1.

---

## 🏗️ Arquitetura Provisionada

```mermaid
flowchart TD
    User["🌐 Torcedor / Cliente (Navegador Web)"] --> ALB["⚖️ Application Load Balancer (ALB)\nPorta 80"]
    
    subgraph ASG_EC2 ["Auto Scaling Group (1 a 3 Instâncias EC2 t3.micro)"]
        EC2_1["💻 EC2 Instância 1\n(API Express :3000 + SQS Worker)"]
        EC2_2["💻 EC2 Instância 2 (Escala sob Carga)\n(API Express :3000 + SQS Worker)"]
    end
    
    ALB -->|Encaminha tráfego HTTP| EC2_1
    ALB -.->|Distribui tráfego| EC2_2
    
    CW["📈 Amazon CloudWatch\nAlarme CPU > 70% (1 min) -> +1\nAlarme CPU < 25% (1 min) -> -1"] -.->|Aciona Políticas| ASG_EC2

    subgraph AWS_SERVICES ["Serviços AWS de Apoio (Parte 1)"]
        RDS[("🐘 Amazon RDS\nPostgreSQL\n(Eventos e Compras)")]
        S3[("🪣 Amazon S3\nBucket de Banners\n(Raw e Processados)")]
        SQS["📬 Amazon SQS\nFila de banners"]
        Lambda["AWS Lambda\nRedimensiona banners"]
        SNS["📢 Amazon SNS\nTópico de Notificações"]
    end

    EC2_1 --> RDS
    EC2_1 --> S3
    EC2_1 -->|Publica tarefa| SNS
    SNS -->|Assinatura| SQS
    SQS --> Lambda
    Lambda -->|Lê original e grava miniatura| S3
    Lambda -->|Atualiza jogo| RDS
```

---

## 📋 Atendimento aos Requisitos da Especificação

### Serviços AWS usados na aplicação
1. **EC2:** Aplicação Web e API executando em instâncias EC2 (`t3.micro`), inicializadas com script `user_data` que sobe a API Express e o Worker via `systemd`.
2. **Amazon RDS (PostgreSQL):** Banco relacional para dados de eventos e compras de ingressos com controle transacional de concorrência (`db.t3.micro`).
3. **Amazon S3:** Armazenamento de arquivos binários (upload dos banners oficiais dos jogos em `banners/raw/` e banners redimensionados em `banners/processed/`).
4. **Amazon SNS / SQS e AWS Lambda:** A API grava o banner original no S3 e publica a tarefa no SNS, que entrega a mensagem à fila SQS. A Lambda lê o original, gera um JPEG de 400 × 260, grava a miniatura em `banners/processed/`, atualiza o RDS e registra o resultado no CloudWatch Logs. Imagens corrompidas recebem status `failed`. Mensagens com falhas repetidas vão para a DLQ. Consulte os logs da função e a DLQ se um banner permanecer em `pending`.

### Novos recursos (fan-out, e-mail e dashboard)
* **SNS `order-events` → 2 filas SQS (fan-out):** cada compra publica um único `PEDIDO_CONFIRMADO`; a fila `tickets` gera o PDF com QR code (S3, prefixo privado `tickets/`) e a fila `notifications` envia o e-mail. Cada fila tem sua DLQ.
* **SNS `customer-emails` (e-mail aos clientes):** o **SES é bloqueado no AWS Academy** (`explicitDeny`), então o e-mail sai por um tópico SNS com protocolo `email`. No cadastro, a aplicação assina o e-mail do cliente com um **filtro pelo próprio endereço**; a AWS envia um e-mail *"AWS Notification - Subscription Confirmation"* que o cliente precisa confirmar (uma vez). Depois disso, cada compra chega por e-mail com o link do PDF.
* **Dashboard do CloudWatch** (`terraform output cloudwatch_dashboard_url`): CPU do grupo com as linhas de 70%/25%, instâncias em serviço, requisições e latência do ALB, estado dos alarmes, filas e métricas do RDS.

### Parte 2 - Elasticidade e Auto Scaling
* **Application Load Balancer (ALB):** À frente das instâncias distribuindo a carga de trabalho, com health check periódico na rota `/health`.
* **Monitoramento detalhado (1 min) habilitado no Launch Template**, necessário para os alarmes de 60s receberem dados. O `health_check_grace_period` é de 600s para dar tempo ao bootstrap (apt + Node + npm) da instância.
* **Capacidade:** Inicia com **1 instância** (`min_size = 1`, `desired = 1`) e pode crescer até no máximo **3 instâncias** (`max_size = 3`).
* **Regra c) Scale Out:** Se a média de CPU das instâncias exceder **70% por mais de 1 minuto**, uma nova instância é criada.
* **Regra d) Scale In:** Se a média de CPU cair abaixo de **25% por mais de 1 minuto**, uma instância excedente é encerrada.

---

## 🚀 Como Fazer o Deploy com Terraform

### 1. Pré-requisitos
* Terraform instalado (>= 1.5.0)
* Node.js 22, npm e `zip` para empacotar o handler com os binários do `sharp` para Linux x64.
* AWS CLI configurada e autenticada. Confira a conta com `aws sts get-caller-identity`.
* VPC padrão com sub-redes em ao menos duas zonas de disponibilidade.

### 2. Configurar Variáveis
Copie o arquivo de exemplo:
```bash
cp terraform.tfvars.example terraform.tfvars
```
**Obrigatório preencher** `db_password`, `admin_password` e `repo_url` (não há senhas padrão). O `repo_url` deve apontar para o repositório que contém `backend/` e `frontend/` na raiz.

> [!TIP]
> **AWS Academy Learner Lab:** `use_existing_lab_role = true` (usa o instance profile `LabInstanceProfile`, que carrega a role `LabRole`) já é o padrão.
> Se o Terraform falhar ao criar/ler o bucket S3 por causa da SCP do Academy
> (`s3:GetBucketObjectLockConfiguration`), crie o bucket manualmente e use:
> ```hcl
> create_banners_bucket = false
> banners_bucket_name   = "nome-do-seu-bucket"
> ```
> Neste caso, no console do S3 do bucket: desmarque *Block public access* (somente "policies"), e aplique a policy
> `{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::nome-do-seu-bucket/banners/*"}]}`.
> A aplicação não usa ACLs: a leitura pública é feita exclusivamente por essa policy.
>
> **Conta comum:** use `use_existing_lab_role = false` para criar a role com menor privilégio.
>
> **Lambda:** use `banner_lambda_execution_role_arn` se a conta exigir uma role existente. Ela precisa confiar no serviço Lambda e permitir consumo da fila, acesso aos objetos S3, logs e gerenciamento das interfaces da VPC. A identidade que implanta precisa poder associar essa role à função. O perfil da EC2 é uma configuração distinta.
>
> **Rede da Lambda:** o endpoint Gateway de S3 usa a tabela de rotas principal da VPC. Caso as sub-redes usem tabelas próprias, informe `banner_route_table_ids`. Use `banner_gateway_endpoints = []` se o S3 já estiver acessível pelas rotas usadas pela função.
>
> **Opcionais:** `ssh_allowed_cidr` (SSH fechado por padrão) e `acm_certificate_arn` (habilita HTTPS no ALB).
>
> Mantenha `terraform.tfvars`, o plano e o estado fora do Git. As variáveis da Lambda incluem a conexão do laboratório ao PostgreSQL.

### 3. Provisionar a Infraestrutura
```bash
bash build-banner-lambda.sh
terraform init
terraform validate
terraform plan -out=arena.tfplan
terraform apply arena.tfplan
```

Ao finalizar, o Terraform exibirá as saídas (`outputs`), incluindo o link do balanceador:
```bash
application_url = "http://stadium-tickets-alb-XXXXX.us-east-1.elb.amazonaws.com"
```

Acesse esse endereço no seu navegador para utilizar a loja de ingressos!

### Migração de uma implantação anterior

1. Publique a versão nova para que a EC2 possa cloná-la. Mantenha o mesmo estado e configure `banner_lambda_trigger_enabled = false` no primeiro plano.
2. Gere o pacote, revise o plano e aplique. Atualize **todas** as instâncias do grupo para o novo launch template. Use o Instance Refresh se a conta permitir. Se precisar substituir instâncias individualmente, confirme o ID do grupo, preserve a capacidade desejada e acompanhe os destinos no ALB. Em um grupo com uma instância, a substituição pode causar indisponibilidade.
3. Confirme que todos os workers usam `WORKER_CONSUME_BANNERS=false`, com as filas de PDFs e notificações ativas. Altere `banner_lambda_trigger_enabled` para `true`, gere um novo plano e aplique.

### Demonstração do projeto final

1. Abra a URL de `terraform output -raw application_url` e mostre o destino EC2 saudável no ALB.
2. Em `/admin.html`, cadastre um jogo futuro com um banner PNG ou JPEG. Anote o ID e o horário.
3. No S3, localize o original em `banners/raw/` e a miniatura em `banners/processed/`. No CloudWatch Logs, abra o grupo de `terraform output -raw banner_lambda_log_group` e procure o ID do jogo com status `completed`.
4. Mostre a miniatura na vitrine e o registro no PostgreSQL, a partir de um cliente autorizado na VPC. A consulta abaixo identifica a linha usada na demonstração:

   ```sql
   SELECT id, team_home, team_away, processing_status, thumbnail_url
   FROM events
   WHERE id = '<id-do-jogo>';
   ```

5. Confirme uma reserva e baixe o PDF em **Meus ingressos**. Use dados de teste e guarde as evidências do fluxo de banners para a apresentação.

---

## Acompanhar a elasticidade

Abra o dashboard indicado por `terraform output -raw cloudwatch_dashboard_url` para consultar a CPU média, o número de instâncias em serviço e o estado dos alarmes. Consulte **Auto Scaling Groups → Activity** para ver o histórico de criação e encerramento das instâncias.

---

## 🧹 Como Destruir os Recursos para Evitar Custos
Após testar e gravar o vídeo, destrua todos os recursos criados:
```bash
terraform destroy -auto-approve
```
