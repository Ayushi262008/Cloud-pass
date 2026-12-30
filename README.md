# CloudPass — Cloud-Based Bus Pass System

**CloudPass** is a lightweight, zero-dependency Node.js + plain HTML/CSS/JS online bus pass booking system engineered for **security, scalability, dynamic auto-scaling, and reliability**.

## Task Requirements Mapping

| Requirement | Implementation |
| --- | --- |
| **Online ticket booking hosted on the cloud** | Responsive SPA + stateless REST API, containerized with `Dockerfile`, load-balanced via Nginx (`docker-compose.yml`), deployable to Kubernetes (`k8s/`) or AWS (`infra/aws/terraform/`). |
| **Prevent ticket loss** | All passes are persisted in a cloud-backed database bound to the user's account and recoverable across any device. Includes **Rotate QR** to revoke old screenshots/lost devices without losing paid validity. |
| **Prevent ticket theft & forgery** | Passwords hashed with `scrypt` + random salt; stateless HMAC-SHA256 session tokens; signed QR payloads (`BP1.<passCode>.<version>.<hmac16>`); `timingSafeEqual` verification; atomic single-ride redemption (`ALREADY_USED` blocks replays/race conditions); anti-passback cooldown on period passes; instant freeze/report-stolen toggle; passenger ID binding. |
| **Prevent incorrect pricing** | Authoritative server-side fare engine (`src/pricing.js`). Client-supplied `price`, `amount`, `fare`, `total`, `totalCents`, or `discount` fields are ignored and flagged in `audit_logs` (`PRICE_TAMPER_ATTEMPT`). Every quote/booking carries an HMAC `pricingHash`. Idempotency keys prevent double-charging. |
| **Handle high traffic dynamically** | Stateless horizontal replicas (`INSTANCE_ID`), sliding-window rate limiter (`429` + `Retry-After`), graceful `SIGTERM` draining, Prometheus metrics (`/api/metrics`), Kubernetes HPA (`2 → 20` pods), and AWS ASG Target Tracking policies (CPU + ALB request count). |
| **Test & deploy** | Automated unit/integration/security test suite (`npm test`), concurrent load test script (`npm run load-test`), Docker Compose multi-node cluster, Kubernetes manifests, and AWS Terraform IaC. |

## Kanpur Guide & Hindi Support

- **Kanpur guide (`/kanpur.html`):** route finder with map, voice search, crowd reports, student pass planner, offline passes, trip sharing and SOS. Routes and fares are sample data.
- **Hindi:** the हिन्दी button machine-translates page text through `translate.cjs`, which adds `/api/translate` to the server.
- **Translation limits:** needs internet, uses a free unofficial Google endpoint that may be rate-limited, can make mistakes, and sends page text to Google. The Docker and Kubernetes setups have not been checked with it.

## Architecture

```mermaid
flowchart LR
    U["Commuters & Conductors (Web / Mobile)"] --> LB["Load Balancer (Nginx / K8s Ingress / AWS ALB)"]
    LB --> A1["CloudPass Node 1 (Stateless)"]
    LB --> A2["CloudPass Node 2 (Stateless)"]
    LB --> A3["CloudPass Node N (Auto-Scaled)"]
    A1 --> DB[("Persistent Ledger (SQLite WAL locally / Multi-AZ RDS PostgreSQL in prod)")]
    A2 --> DB
    A3 --> DB
    A1 -. "/api/metrics" .-> P["Prometheus / CloudWatch → HPA / ASG"]
```

## Quick Start (Local)

Requires **Node.js 22.13+** (verified on Node.js 24.x). Zero `npm install` needed!

```bash
# run from the project folder
npm start
```

Open **http://localhost:3000**.

### Seeded Demo Accounts
- **Commuter (Student — 25% verified discount):** `alice@cloudpass.io` / `Pass1234!`
- **Conductor / Admin (Verification Desk & Global Audit):** `conductor@cloudpass.io` / `Admin1234!`
- **Promo Codes:** `CLOUD10` (10% off), `COMMUTE5` (5% off)

## Testing & Load Benchmarking

Run the full automated test suite (auth, pricing tamper blocking, idempotency, QR rotation, atomic double-scan race protection, anti-passback, rate limiting, QR matrix generation):

```bash
npm test
```

Run the concurrent load test against a running server (or Nginx LB on port `8080`):

```bash
node scripts/load-test.js --url http://localhost:3000 --requests 200 --concurrency 20
```

## Cloud Deployment Options

### 1. Multi-Node Docker Compose (Local Load-Balanced Cluster)
Runs **3 stateless CloudPass containers** behind an **Nginx least-connections load balancer** on port `8080`:

```bash
docker compose up --build -d
node scripts/load-test.js --url http://localhost:8080 --requests 300 --concurrency 25
```

Check the `Node Spread` line in the load-test output to confirm traffic is distributed evenly across `cloudpass-node-1`, `cloudpass-node-2`, and `cloudpass-node-3`.

### 2. Kubernetes with Horizontal Pod Autoscaler (HPA)
```bash
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/configmap-secret.yaml
kubectl apply -f k8s/deployment.yaml
kubectl apply -f k8s/service.yaml
kubectl apply -f k8s/pdb.yaml
kubectl apply -f k8s/hpa.yaml
kubectl apply -f k8s/ingress.yaml
```
`k8s/hpa.yaml` scales pods dynamically from **2 → 20 replicas** on CPU (65%) and memory (75%) with fast scale-up and 5-minute safe scale-down stabilization.

### 3. AWS Auto Scaling via Terraform
```bash
cd infra/aws/terraform
terraform init
terraform plan
terraform apply
```
Provisions a Multi-AZ VPC, security groups, Application Load Balancer (`/api/ready` health checks), Launch Template, Auto Scaling Group (`2 → 12` instances), CPU & ALB request-count Target Tracking policies, and a CloudWatch 5xx alarm.

> **Production Note:** Set a strong random `APP_SECRET` shared across all instances (via AWS Secrets Manager / Kubernetes Secrets) and swap the local `node:sqlite` storage adapter for managed PostgreSQL (e.g. Multi-AZ AWS RDS) when scaling across separate compute hosts.

## Traditional Booking Sites vs. CloudPass

| Dimension | Traditional Fixed Server | CloudPass |
| --- | --- | --- |
| Peak Traffic Handling | Crashes or stalls when fixed CPU saturates | Dynamic HPA / ASG provisioning keeps p95 latency flat |
| Ticket Storage | Paper / device-local PDF (easy to lose) | Account-linked cloud ledger with instant recovery |
| Theft / Screenshot Sharing | Static barcodes easily copied | HMAC-signed rotating QR + anti-passback + instant freeze |
| Fare Integrity | Vulnerable to client-side price tampering | Server-only fare calculation + audit logging + idempotency |
| Deployments | Maintenance downtime windows | Rolling zero-downtime updates + readiness probes + PDB |
