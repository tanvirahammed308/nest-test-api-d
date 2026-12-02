
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Stripe from "stripe";

import { PrismaService } from "../prisma/prisma.service.js";
import { CreateCheckoutDto } from "./dto/create-checkout.dto.js";

@Injectable()
export class PaymentsService {
  private readonly stripe: Stripe;
  private readonly frontendUrl: string;
  private readonly webhookSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {
    const secretKey =
      this.configService.get<string>("STRIPE_SECRET_KEY");

    const webhookSecret =
      this.configService.get<string>("STRIPE_WEBHOOK_SECRET");

    const frontendUrl =
      this.configService.get<string>("FRONTEND_URL");

    if (!secretKey || !webhookSecret || !frontendUrl) {
      throw new Error("Stripe environment variables are missing");
    }

    this.stripe = new Stripe(secretKey);
    this.webhookSecret = webhookSecret;
    this.frontendUrl = frontendUrl.replace(/\/$/, "");
  }

  async createCheckoutSession(
    userId: number,
    dto: CreateCheckoutDto,
  ): Promise<{
    checkoutUrl: string;
    sessionId: string;
    orderId: number;
  }> {
    if (!Number.isInteger(userId) || userId < 1) {
      throw new BadRequestException("Invalid user ID");
    }

    // Combine duplicate product IDs.
    const requestedItems = new Map<number, number>();

    for (const item of dto.items) {
      const previousQuantity =
        requestedItems.get(item.productId) ?? 0;

      requestedItems.set(
        item.productId,
        previousQuantity + item.quantity,
      );
    }

    const productIds = [...requestedItems.keys()];

    const products = await this.prisma.product.findMany({
      where: {
        id: {
          in: productIds,
        },
      },
    });

    if (products.length !== productIds.length) {
      throw new NotFoundException(
        "One or more products were not found",
      );
    }

    const orderItems = products.map((product) => {
      const quantity =
        requestedItems.get(product.id) ?? 0;

      if (quantity < 1) {
        throw new BadRequestException(
          "Invalid product quantity",
        );
      }

      if (product.stock < quantity) {
        throw new BadRequestException(
          `${product.name} does not have enough stock`,
        );
      }

      if (
        !Number.isFinite(product.price) ||
        product.price <= 0
      ) {
        throw new BadRequestException(
          `${product.name} has an invalid price`,
        );
      }

      return {
        productId: product.id,
        productName: product.name,
        productImage: product.image,
        quantity,
        unitPrice: product.price,
      };
    });

    const total = orderItems.reduce(
      (sum, item) =>
        sum + item.unitPrice * item.quantity,
      0,
    );

    if (!Number.isFinite(total) || total <= 0) {
      throw new BadRequestException(
        "Invalid order total",
      );
    }

    // Create pending order using database prices.
    const order = await this.prisma.order.create({
      data: {
        userId,
        total,
        status: "pending",
        paymentStatus: "unpaid",
        shippingAddress: dto.shippingAddress,
        items: {
          create: orderItems,
        },
      },
    });

    try {
      const session =
        await this.stripe.checkout.sessions.create({
          mode: "payment",

          // Payment methods are configured in Stripe Dashboard.
          line_items: orderItems.map((item) => ({
            quantity: item.quantity,
            price_data: {
              currency: "usd",
              unit_amount: Math.round(
                item.unitPrice * 100,
              ),
              product_data: {
                name: item.productName,
                ...(item.productImage
                  ? {
                      images: [item.productImage],
                    }
                  : {}),
              },
            },
          })),

          client_reference_id: String(order.id),

          metadata: {
            orderId: String(order.id),
            userId: String(userId),
          },

          success_url:
            `${this.frontendUrl}/checkout/success` +
            "?session_id={CHECKOUT_SESSION_ID}",

          cancel_url:
            `${this.frontendUrl}/checkout/cancel`,
        });

      if (!session.url) {
        throw new Error(
          "Stripe did not return a checkout URL",
        );
      }

      await this.prisma.order.update({
        where: {
          id: order.id,
        },
        data: {
          stripeCheckoutSessionId: session.id,
        },
      });

      return {
        checkoutUrl: session.url,
        sessionId: session.id,
        orderId: order.id,
      };
    } catch (error: unknown) {
      await this.prisma.order.update({
        where: {
          id: order.id,
        },
        data: {
          status: "payment_failed",
          paymentStatus: "failed",
        },
      });

      console.error(
        "Stripe Checkout creation failed:",
        error,
      );

      throw new InternalServerErrorException(
        "Unable to create Stripe Checkout Session",
      );
    }
  }

  async handleWebhook(
    rawBody: Buffer,
    signature: string | undefined,
  ): Promise<{ received: true }> {
    if (!signature) {
      throw new BadRequestException(
        "Missing Stripe signature",
      );
    }

    let event: Stripe.Event;

    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signature,
        this.webhookSecret,
      );
    } catch {
      throw new BadRequestException(
        "Invalid Stripe webhook signature",
      );
    }

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session =
          event.data.object as Stripe.Checkout.Session;

        if (session.payment_status === "paid") {
          await this.completePaidOrder(event, session);
        }

        break;
      }

      case "checkout.session.expired": {
        const session =
          event.data.object as Stripe.Checkout.Session;

        await this.expireOrder(event, session);
        break;
      }

      default:
        break;
    }

    return { received: true };
  }

  private async completePaidOrder(
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const orderIdValue = session.metadata?.orderId;

    if (!orderIdValue) {
      throw new BadRequestException(
        "Stripe session has no order ID",
      );
    }

    const orderId = Number(orderIdValue);

    if (!Number.isInteger(orderId) || orderId < 1) {
      throw new BadRequestException(
        "Invalid order ID",
      );
    }

    const order = await this.prisma.order.findUnique({
      where: {
        id: orderId,
      },
      include: {
        items: true,
      },
    });

    if (!order) {
      throw new NotFoundException("Order not found");
    }

    if (
      order.stripeCheckoutSessionId !== session.id
    ) {
      throw new BadRequestException(
        "Stripe session does not match order",
      );
    }

    if (order.paymentStatus === "paid") {
      return;
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.stripeEvent.create({
          data: {
            id: event.id,
            type: event.type,
          },
        });

        for (const item of order.items) {
          const stockResult =
            await tx.product.updateMany({
              where: {
                id: item.productId,
                stock: {
                  gte: item.quantity,
                },
              },
              data: {
                stock: {
                  decrement: item.quantity,
                },
              },
            });

          if (stockResult.count !== 1) {
            throw new Error("INSUFFICIENT_STOCK");
          }
        }

        const updatedOrder =
          await tx.order.updateMany({
            where: {
              id: order.id,
              paymentStatus: "unpaid",
            },
            data: {
              status: "paid",
              paymentStatus: "paid",
              stripePaymentIntentId:
                typeof session.payment_intent === "string"
                  ? session.payment_intent
                  : null,
            },
          });

        if (updatedOrder.count !== 1) {
          throw new Error("ORDER_ALREADY_PROCESSED");
        }
      });
    } catch (error: unknown) {
      if (this.isPrismaDuplicateError(error)) {
        return;
      }

      if (
        error instanceof Error &&
        error.message === "ORDER_ALREADY_PROCESSED"
      ) {
        return;
      }

      if (
        error instanceof Error &&
        error.message === "INSUFFICIENT_STOCK"
      ) {
        await this.refundStockIssue(
          event,
          session,
          order.id,
        );
        return;
      }

      throw error;
    }
  }

  private async refundStockIssue(
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
    orderId: number,
  ): Promise<void> {
    const paymentIntent = session.payment_intent;

    if (typeof paymentIntent !== "string") {
      await this.prisma.order.update({
        where: {
          id: orderId,
        },
        data: {
          status: "payment_review",
          paymentStatus: "paid_stock_issue",
        },
      });

      return;
    }

    try {
      await this.stripe.refunds.create(
        {
          payment_intent: paymentIntent,
          reason: "requested_by_customer",
        },
        {
          idempotencyKey:
            `stock-issue-refund-${event.id}`,
        },
      );

      await this.prisma.$transaction([
        this.prisma.order.update({
          where: {
            id: orderId,
          },
          data: {
            status: "refunded",
            paymentStatus: "refunded",
          },
        }),

        this.prisma.stripeEvent.create({
          data: {
            id: event.id,
            type: event.type,
          },
        }),
      ]);
    } catch (error: unknown) {
      if (this.isPrismaDuplicateError(error)) {
        return;
      }

      console.error(
        "Stock issue refund failed:",
        error,
      );

      await this.prisma.order.update({
        where: {
          id: orderId,
        },
        data: {
          status: "payment_review",
          paymentStatus: "paid_stock_issue",
        },
      });

      throw new InternalServerErrorException(
        "Payment requires manual review",
      );
    }
  }

  private async expireOrder(
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const orderIdValue = session.metadata?.orderId;

    if (!orderIdValue) return;

    const orderId = Number(orderIdValue);

    if (!Number.isInteger(orderId) || orderId < 1) {
      return;
    }

    try {
      await this.prisma.$transaction([
        this.prisma.stripeEvent.create({
          data: {
            id: event.id,
            type: event.type,
          },
        }),

        this.prisma.order.updateMany({
          where: {
            id: orderId,
            paymentStatus: "unpaid",
          },
          data: {
            status: "cancelled",
            paymentStatus: "expired",
          },
        }),
      ]);
    } catch (error: unknown) {
      if (this.isPrismaDuplicateError(error)) {
        return;
      }

      throw error;
    }
  }

  private isPrismaDuplicateError(
    error: unknown,
  ): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002"
    );
  }
}
