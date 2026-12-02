
import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";

import type { RawBodyRequest } from "@nestjs/common";

import { AuthGuard } from "@nestjs/passport";
import type { Request } from "express";

import { PaymentsService } from "./payments.service.js";
import { CreateCheckoutDto } from "./dto/create-checkout.dto.js";

interface AuthenticatedRequest extends Request {
  user: {
    sub: string | number;
  };
}

@Controller("payments")
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
  ) {}

  @UseGuards(AuthGuard("jwt"))
  @Post("checkout")
  createCheckout(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateCheckoutDto,
  ) {
    const userId = Number(req.user.sub);

    if (!Number.isInteger(userId) || userId < 1) {
      throw new BadRequestException(
        "Invalid authenticated user",
      );
    }

    return this.paymentsService.createCheckoutSession(
      userId,
      dto,
    );
  }

  @Post("webhook")
  handleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers("stripe-signature")
    signature: string | undefined,
  ) {
    if (!req.rawBody) {
      throw new BadRequestException(
        "Raw request body is required",
      );
    }

    return this.paymentsService.handleWebhook(
      req.rawBody,
      signature,
    );
  }
}
