import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  ApiAuthSecurity,
  ApiValidationError,
  ApiZodBody,
} from "../../common/swagger/zod-openapi.util";
import type { User } from "../../database/database.types";
import { AiIntelligenceService } from "./ai-intelligence.service";
import {
  type AnalyzeAgreementDto,
  AnalyzeAgreementSchema,
  type CompareAgreementsDto,
  CompareAgreementsSchema,
  type CopilotAskDto,
  CopilotAskSchema,
  type DecideActionDto,
  DecideActionSchema,
  type EvaluateAccuracyDto,
  EvaluateAccuracySchema,
  type ExecuteActionDto,
  ExecuteActionSchema,
  type ProposeActionDto,
  ProposeActionSchema,
} from "./dto/ai-intelligence.dto";

@ApiTags("AI Intelligence")
@ApiAuthSecurity()
@Controller("ai")
@UseGuards(JwtAuthGuard, RolesGuard)
export class AiIntelligenceController {
  constructor(private readonly ai: AiIntelligenceService) {}

  // --- 13.1 AI Finance Copilot ---

  @Get("copilot/prompts")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "List recommended executive finance questions grounded in workspace records",
  })
  @ApiOkResponse({ description: "Starter prompt list." })
  prompts() {
    return this.ai.getCopilotPrompts();
  }

  @Post("copilot/ask")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Ask the AI Finance Copilot (every answer cites underlying financial records, formulas, and respects COGS RBAC)",
  })
  @ApiZodBody(CopilotAskSchema)
  @ApiOkResponse({ description: "Grounded natural-language answer with evidenceRefs and formula." })
  @ApiValidationError()
  askCopilot(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CopilotAskSchema)) dto: CopilotAskDto,
  ) {
    return this.ai.askCopilot(user, dto);
  }

  // --- 13.2 Predictive Intelligence ---

  @Get("dashboard")
  @ApiOperation({summary:"Read invoice schedules, predictions, recommendations and executive report from one workspace snapshot"})
  @ApiOkResponse({description:"Workspace overview with up to 100 priority claim predictions and full portfolio totals."})
  @Roles("founder", "ca", "ops")
  dashboard(@CurrentUser() user: User) {
    return this.ai.dashboard(user);
  }

  @Get("predictive/overview")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Run all 9 predictive FinOps models (leakage, recovery probability & amount, cash-flow, payment delay, stockout, expiry loss, margin alerts, MAD anomalies)",
  })
  @ApiOkResponse({ description: "Full predictive intelligence report in integer paise." })
  predictiveOverview(@CurrentUser() user: User) {
    return this.ai.getPredictiveOverview(user);
  }

  // --- 13.3 AI Agreement Intelligence ---

  @Post("agreements/analyze")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Extract commercial clauses, flag unfavorable terms, and quantify negotiation opportunities",
  })
  @ApiZodBody(AnalyzeAgreementSchema)
  @ApiOkResponse({
    description: "Structured clause extraction, risk findings, and negotiation levers.",
  })
  @ApiValidationError()
  analyzeAgreement(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(AnalyzeAgreementSchema)) dto: AnalyzeAgreementDto,
  ) {
    return this.ai.analyzeAgreement(user, dto);
  }

  @Post("agreements/compare")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Compare two commercial agreement versions, detect term changes, and quantify annualized INR impact",
  })
  @ApiZodBody(CompareAgreementsSchema)
  @ApiOkResponse({
    description: "Side-by-side semantic contract diff and annualized margin delta.",
  })
  @ApiValidationError()
  compareAgreements(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(CompareAgreementsSchema)) dto: CompareAgreementsDto,
  ) {
    return this.ai.compareAgreements(user, dto);
  }

  @Get("agreements/renewals")
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "List upcoming commercial rate-card and agreement contract renewal reminders",
  })
  @ApiOkResponse({ description: "Categorized renewal countdown reminders." })
  getRenewals(@CurrentUser() user: User) {
    return this.ai.getContractRenewals(user);
  }

  // --- 13.4 Intelligent Automation, Reporting & Accuracy Evaluation ---

  @Get("automation/recommendations")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary: "Get prioritized explainable recovery & ops recommendations plus human-approval queue",
  })
  @ApiOkResponse({ description: "Ranked automation suggestions and persisted approval decisions." })
  recommendations(@CurrentUser() user: User) {
    return this.ai.getAutomationRecommendations(user);
  }

  @Post("automation/prepare-evidence/:claimId")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary:
      "Auto-compile claim evidence readiness checklist and KAM dispute email draft (does not dispatch externally)",
  })
  @ApiParam({ name: "claimId", description: "Reconciliation claim ID" })
  @ApiOkResponse({ description: "Prepared evidence dossier checklist and draft email." })
  prepareEvidence(@CurrentUser() user: User, @Param("claimId") claimId: string) {
    return this.ai.prepareEvidencePack(user, claimId);
  }

  @Post("automation/propose")
  @Roles("founder", "ca", "ops")
  @ApiOperation({
    summary: "Queue an explainable AI recommendation for mandatory human approval",
  })
  @ApiZodBody(ProposeActionSchema)
  @ApiOkResponse({ description: "Proposal recorded with status PROPOSED." })
  @ApiValidationError()
  proposeAction(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(ProposeActionSchema)) dto: ProposeActionDto,
  ) {
    return this.ai.proposeAction(user, dto);
  }

  @Post("automation/:id/decide")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Human-in-the-loop APPROVE or REJECT decision for a proposed AI action (Founder / CA only)",
  })
  @ApiParam({ name: "id", description: "AI decision ID" })
  @ApiZodBody(DecideActionSchema)
  @ApiOkResponse({ description: "Decision recorded and logged to hash-chained AuditLog." })
  @ApiValidationError()
  decideAction(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(DecideActionSchema)) dto: DecideActionDto,
  ) {
    return this.ai.decideAction(user, id, dto);
  }

  @Post("automation/:id/execute")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Execute a consequential AI action (strictly blocked unless human status === APPROVED)",
  })
  @ApiParam({ name: "id", description: "AI decision ID" })
  @ApiZodBody(ExecuteActionSchema, { required: false })
  @ApiOkResponse({ description: "Approved action executed and audit-logged." })
  @ApiValidationError()
  executeAction(
    @CurrentUser() user: User,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ExecuteActionSchema)) dto: ExecuteActionDto,
  ) {
    return this.ai.executeApprovedAction(user, id, dto);
  }

  @Get("reports/executive")
  @Roles("founder", "ca", "ops", "agency")
  @ApiOperation({
    summary:
      "Generate personalized natural-language executive report tailored to active role (Founder / CA / Ops)",
  })
  @ApiOkResponse({ description: "Structured sections + downloadable Markdown executive brief." })
  executiveReport(@CurrentUser() user: User) {
    return this.ai.getExecutiveReport(user);
  }

  @Get("accuracy")
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Measure AI calibration accuracy (Brier score, amount accuracy %, acceptance rate, realized ₹)",
  })
  @ApiOkResponse({ description: "AI accuracy and calibration scorecard." })
  accuracyMetrics(@CurrentUser() user: User) {
    return this.ai.getAccuracyMetrics(user);
  }

  @Post("accuracy/evaluate")
  @HttpCode(HttpStatus.OK)
  @Roles("founder", "ca")
  @ApiOperation({
    summary:
      "Record a manual outcome in paise separately from verified bank credits and backtest scores",
  })
  @ApiZodBody(EvaluateAccuracySchema)
  @ApiOkResponse({ description: "Outcome recorded and updated Brier/accuracy metrics returned." })
  @ApiValidationError()
  evaluateAccuracy(
    @CurrentUser() user: User,
    @Body(new ZodValidationPipe(EvaluateAccuracySchema)) dto: EvaluateAccuracyDto,
  ) {
    return this.ai.evaluateAccuracyOutcome(user, dto);
  }
}
