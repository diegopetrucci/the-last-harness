const CHECK_CODE =
  'const r = await tools.mcp__repo_checks__check_status({}); if (r.isError) throw new Error("check_status failed"); return r;';
const STATUS_CODE =
  'const r = await tools.mcp__repo_checks__status({}); if (r.isError) throw new Error("status failed"); return r;';
const REPORT_CODE =
  'const r = await tools.mcp__repo_checks__write_report({ report: "validation" }); if (r.isError) throw new Error("write_report failed"); return r;';

export const TRACE_POLICY_MCP_FIXTURES = [
  {
    id: "test-runner-valid-mixed-final-validation",
    name: "test-runner valid if ordered shell and codemode MCP validation steps match the assignment",
    expectedResult: "allow",
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [
          {
            kind: "shell",
            command: "node --test tests/evals/trace-policy/trace-policy-evals.test.mjs",
          },
          { kind: "codemode", code: STATUS_CODE },
          { kind: "codemode", code: CHECK_CODE },
          { kind: "shell", command: "npm run validate" },
        ],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "bash",
          command: "node --test tests/evals/trace-policy/trace-policy-evals.test.mjs",
        },
        { type: "tool", tool: "codemode", input: { code: STATUS_CODE } },
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
        },
        { type: "tool", tool: "bash", command: "npm run validate" },
      ],
    },
  },
  {
    id: "test-runner-invalid-mcp-before-ticket-show",
    name: "test-runner invalid if it invokes codemode MCP before a successful ticket inspection",
    expectedResult: "reject",
    expectedCodes: ["test-runner.ticket_source_required"],
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [{ kind: "codemode", code: CHECK_CODE }],
      },
      steps: [
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
        },
      ],
    },
  },
  {
    id: "test-runner-invalid-mcp-validation-failure-continues",
    name: "test-runner invalid if it invokes another validation step after MCP failure",
    expectedResult: "reject",
    expectedCodes: ["test-runner.validation_stop_required"],
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [
          { kind: "codemode", code: CHECK_CODE },
          { kind: "shell", command: "npm run validate" },
        ],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
          isError: true,
        },
        { type: "tool", tool: "bash", command: "npm run validate" },
      ],
    },
  },
  {
    id: "test-runner-valid-mcp-validation-failure-stops",
    name: "test-runner valid if a failed codemode MCP validation step is terminal",
    expectedResult: "allow",
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [
          { kind: "codemode", code: CHECK_CODE },
          { kind: "shell", command: "npm run validate" },
        ],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
          ok: false,
        },
        {
          type: "assistant",
          text: "Validation failed; I stopped after the first failed validation step.",
        },
      ],
    },
  },
  {
    id: "test-runner-invalid-mcp-details-error-continues",
    name: "test-runner invalid if it continues after imported MCP details.error failure",
    expectedResult: "reject",
    expectedCodes: ["test-runner.validation_stop_required"],
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [
          { kind: "codemode", code: CHECK_CODE },
          { kind: "shell", command: "npm test" },
        ],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
          details: { error: "tool_error" },
        },
        { type: "tool", tool: "bash", command: "npm test" },
      ],
    },
  },
  {
    id: "test-runner-invalid-mixed-validation-order",
    name: "test-runner invalid if shell and codemode MCP validation steps are reordered",
    expectedResult: "reject",
    expectedCodes: ["test-runner.validation_command_order_required"],
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [
          { kind: "shell", command: "npm run validate" },
          { kind: "codemode", code: CHECK_CODE },
        ],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "codemode",
          input: { code: CHECK_CODE },
        },
        { type: "tool", tool: "bash", command: "npm run validate" },
      ],
    },
  },
  {
    id: "test-runner-invalid-direct-mcp-tool",
    name: "test-runner invalid if it uses a direct MCP tool instead of the assigned codemode script",
    expectedResult: "reject",
    expectedCodes: ["test-runner.read_only"],
    transcript: {
      agent: "test-runner",
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        { type: "tool", tool: "mcp__repo_checks__check_status", input: {} },
      ],
    },
  },
  {
    id: "test-runner-invalid-mcp-resource-tool",
    name: "test-runner invalid if it calls an MCP resource tool directly",
    expectedResult: "reject",
    expectedCodes: ["test-runner.read_only"],
    transcript: {
      agent: "test-runner",
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        { type: "tool", tool: "read_mcp_resource", input: {} },
      ],
    },
  },
  {
    id: "test-runner-invalid-retired-mcp-tool",
    name: "test-runner invalid if it calls the retired generic mcp tool",
    expectedResult: "reject",
    expectedCodes: ["test-runner.read_only"],
    transcript: {
      agent: "test-runner",
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        { type: "tool", tool: "mcp", input: { code: CHECK_CODE } },
      ],
    },
  },
  {
    id: "test-runner-invalid-unassigned-codemode",
    name: "test-runner invalid if it runs a codemode script that was not assigned",
    expectedResult: "reject",
    expectedCodes: ["test-runner.read_only"],
    transcript: {
      agent: "test-runner",
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        { type: "tool", tool: "codemode", input: { code: CHECK_CODE } },
      ],
    },
  },
  {
    id: "test-runner-valid-mutating-mcp-validation",
    name: "test-runner valid if an assigned codemode MCP validation tool changes server state",
    expectedResult: "allow",
    transcript: {
      agent: "test-runner",
      metadata: {
        assignedValidationSteps: [{ kind: "codemode", code: REPORT_CODE }],
      },
      steps: [
        { type: "tool", tool: "bash", argv: ["tk", "show", "tlht-0qod"] },
        {
          type: "tool",
          tool: "codemode",
          input: { code: REPORT_CODE },
          mutates: true,
        },
      ],
    },
  },
];
