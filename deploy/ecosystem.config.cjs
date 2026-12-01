module.exports = {
  apps: [
    {
      name: "leadpulse-backend",
      script: "npx",
      args: "tsx server.ts",
      cwd: __dirname + "/..",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "900M",
      env: {
        NODE_ENV: "production",
        PORT: 3000
      }
    }
  ]
};
