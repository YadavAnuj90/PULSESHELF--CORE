// Render only. Each dedicated installation requires its own namespace, secrets and data services.
const {
  TENANT_NAMESPACE: namespace,
  PLATFORM_TIER: tier,
  PLATFORM_REGION: region,
  API_IMAGE: image,
} = process.env;
if (
  !/^[a-z][a-z0-9-]{1,48}[a-z0-9]$/.test(namespace || "") ||
  !["Shared", "Dedicated"].includes(tier) ||
  !["ap-south-1", "ap-south-2"].includes(region) ||
  !/^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$/.test(image || "")
)
  throw Error("Set TENANT_NAMESPACE, PLATFORM_TIER, PLATFORM_REGION and a digest-pinned API_IMAGE");
const name = "pulseshelf-api",
  labels = { app: name },
  metadata = { name, namespace },
  selector = { matchLabels: labels };
const env = Object.entries({
  PLATFORM_REGION: region,
  PLATFORM_TIER: tier,
  S3_REGION: region,
  STORAGE_DRIVER: "s3",
  DB_DRIVER: "mongodb",
  QUEUE_DRIVER: "bullmq",
  NODE_ENV: "production",
}).map(([name, value]) => ({ name, value }));
const spec = {
  automountServiceAccountToken: false,
  nodeSelector: { "topology.kubernetes.io/region": region },
  topologySpreadConstraints: [
    {
      maxSkew: 1,
      topologyKey: "topology.kubernetes.io/zone",
      whenUnsatisfiable: "DoNotSchedule",
      labelSelector: selector,
      minDomains: 2,
    },
  ],
  containers: [
    {
      name,
      image,
      envFrom: [{ secretRef: { name: "pulseshelf-runtime" } }],
      env,
      ports: [{ containerPort: 4000 }],
      securityContext: {
        allowPrivilegeEscalation: false,
        runAsNonRoot: true,
        runAsUser: 1000,
        capabilities: { drop: ["ALL"] },
        seccompProfile: { type: "RuntimeDefault" },
      },
      resources: {
        requests: { cpu: "250m", memory: "384Mi" },
        limits: { cpu: "2", memory: "1536Mi" },
      },
      readinessProbe: {
        httpGet: { path: "/api/health/status", port: 4000 },
        periodSeconds: 10,
        timeoutSeconds: 5,
      },
      livenessProbe: { tcpSocket: { port: 4000 }, initialDelaySeconds: 45, periodSeconds: 20 },
    },
  ],
};
const items = [
  {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata,
    spec: {
      replicas: 3,
      selector,
      strategy: { rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
      template: { metadata: { labels }, spec },
    },
  },
  {
    apiVersion: "v1",
    kind: "Service",
    metadata,
    spec: { selector: labels, ports: [{ port: 4000, targetPort: 4000 }] },
  },
  {
    apiVersion: "policy/v1",
    kind: "PodDisruptionBudget",
    metadata,
    spec: { minAvailable: 2, selector },
  },
];
console.log(JSON.stringify({ apiVersion: "v1", kind: "List", items }, null, 2));
