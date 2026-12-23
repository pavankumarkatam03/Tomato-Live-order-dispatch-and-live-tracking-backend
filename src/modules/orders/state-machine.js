import { Errors } from '../../utils/errors.js';

export const ORDER_STATUS = Object.freeze({
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

export const LEGAL_TRANSITIONS = Object.freeze({
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
});

export const TRANSITION_ROLES = Object.freeze({
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
});

export function validateTransition({ order, targetStatus, actor }) {
  if (!Object.values(ORDER_STATUS).includes(targetStatus)) {
    throw Errors.badRequest(
      'INVALID_STATUS',
      `Unknown order status '${targetStatus}'. Valid statuses: ${Object.values(ORDER_STATUS).join(', ')}`,
    );
  }

  const fromStatus = order.status;
  if (fromStatus === targetStatus) {
    throw Errors.conflict(
      'INVALID_TRANSITION',
      `Order is already in status '${fromStatus}'`,
      { from: fromStatus, to: targetStatus },
    );
  }

  const allowedTargets = LEGAL_TRANSITIONS[fromStatus] || [];
  if (!allowedTargets.includes(targetStatus)) {
    throw Errors.conflict(
      'INVALID_TRANSITION',
      `Illegal order transition from '${fromStatus}' to '${targetStatus}'`,
      { from: fromStatus, to: targetStatus, allowed: allowedTargets },
    );
  }

  const ruleKey = `${fromStatus}->${targetStatus}`;
  const allowedRoles = TRANSITION_ROLES[ruleKey] || ['admin'];
  if (!allowedRoles.includes(actor.role)) {
    throw Errors.forbidden(
      `Role '${actor.role}' cannot transition order from '${fromStatus}' to '${targetStatus}'`,
      'ROLE_TRANSITION_DENIED',
    );
  }

  // Ownership checks for non-admins
  if (actor.role === 'customer' && order.customer_id !== actor.userId) {
    throw Errors.forbidden('Customers can only cancel their own orders');
  }
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.restaurantId) {
    throw Errors.forbidden('Restaurants can only update their own orders');
  }
  if (actor.role === 'rider') {
    if (!order.assigned_rider_id || order.assigned_rider_id !== actor.riderId) {
      throw Errors.forbidden(
        'Only the rider assigned to this order can mark it PICKED_UP or DELIVERED',
        'RIDER_NOT_ASSIGNED',
      );
    }
  }

  // M6 Payment Gate: order can only be accepted AFTER payment succeeds
  if (targetStatus === ORDER_STATUS.ACCEPTED && order.payment_status !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      'Order cannot be accepted until payment succeeds',
      { order_id: order.id, payment_status: order.payment_status },
    );
  }
}
