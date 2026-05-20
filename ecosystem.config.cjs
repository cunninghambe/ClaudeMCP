module.exports = {
  apps: [
    {
      name: 'claude-mcp',
      script: 'dist/index.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      watch: false,
      env_file: '.env',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
