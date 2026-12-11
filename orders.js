const pool = require('./db');
const crypto = require('crypto');
const inventoryService = require('./inventoryService');
const orderService = require('./orderService');
const paymentService = require('./paymentService');
const notificationService = require('./notificationService');
const billState = require('./billState');
const emailService = require('./emailService');

const logApiResponse = (endpoint, details) => {
    if (process.env.DEBUG_API_RESPONSES === 'true') {
        console.log(`[API Debug] ${endpoint}`, details);
    }
};

/// Admin-facing labels para sa takeout: gamitin ang Google customer name/email,
/// hindi ang virtual table number (900000 + customer_id, hal. 9090990).
const buildServiceIdentity = (row = {}, fallbackFulfillmentType = null) => {
    const isTakeout =
        Boolean(row.is_takeout) ||
        String(fallbackFulfillmentType || '').toUpperCase() === 'TAKEOUT';
    const customerName = String(row.customer_name || '').trim();
    const customerEmail = String(row.customer_email || '').trim();
    const who = customerName && customerEmail
        ? `${customerName} (${customerEmail})`
        : (customerName || customerEmail);
    return {
        isTakeout,
        customerName,
        customerEmail,
        label: isTakeout ? (who ? `Takeout — ${who}` : 'Takeout') : null
    };
};

const resolveServiceIdentity = async (
    queryFn,
    { sessionId = null, orderId = null, customerId = null, tableId = null, fulfillmentType = null } = {}
) => {
    try {
        if (customerId != null && sessionId == null && orderId == null) {
            const { rows } = await queryFn(
                `SELECT ca.email AS customer_email,
                        NULLIF(TRIM(COALESCE(cp.given_name, '') || ' ' || COALESCE(cp.family_name, '')), '') AS customer_name
                   FROM customer_accounts ca
                   LEFT JOIN customer_profiles cp ON cp.customer_id = ca.id
                  WHERE ca.id = $1::int`,
                [Number(customerId)]
            );
            return buildServiceIdentity(rows[0] || {}, fulfillmentType);
        }

        // Kapag partikular na order ang tinutukoy, iyon lang ang ituturing —
        // para hindi maging "Takeout" ang dine-in ticket sa iisang session
        // dahil lang may takeout order ang katabi nito.
        if (orderId != null) {
            const { rows } = await queryFn(
                `SELECT
                     UPPER(COALESCE(o.fulfillment_type, 'DINE_IN')) = 'TAKEOUT'
                     OR COALESCE(t.is_virtual, FALSE) AS is_takeout,
                     ca.email AS customer_email,
                     NULLIF(TRIM(COALESCE(cp.given_name, '') || ' ' || COALESCE(cp.family_name, '')), '') AS customer_name
                   FROM orders o
                   LEFT JOIN tables t ON t.id = o.table_id
                   LEFT JOIN customer_accounts ca ON o.customer_id = ca.id
                   LEFT JOIN customer_profiles cp ON cp.customer_id = ca.id
                  WHERE o.id = $1::int`,
                [Number(orderId)]
            );
            return buildServiceIdentity(rows[0] || {}, fulfillmentType);
        }

        const conditions = [];
        const values = [];
        if (sessionId != null) {
            values.push(Number(sessionId));
            conditions.push(`o.session_id = $${values.length}::int`);
        }
        if (orderId != null) {
            values.push(Number(orderId));
            conditions.push(`o.id = $${values.length}::int`);
        }
        if (customerId != null) {
            values.push(Number(customerId));
            conditions.push(`o.customer_id = $${values.length}::int`);
        }
        if (tableId != null) {
            values.push(Number(tableId));
            conditions.push(`t.id = $${values.length}::int`);
        }
        if (conditions.length === 0) {
            return buildServiceIdentity({}, fulfillmentType);
        }

        const { rows } = await queryFn(
            `SELECT
                 BOOL_OR(
                     UPPER(COALESCE(o.fulfillment_type, 'DINE_IN')) = 'TAKEOUT'
                     OR COALESCE(t.is_virtual, FALSE)
                 ) AS is_takeout,
                 MAX(ca.email) AS customer_email,
                 MAX(NULLIF(TRIM(COALESCE(cp.given_name, '') || ' ' || COALESCE(cp.family_name, '')), '')) AS customer_name
               FROM orders o
               LEFT JOIN tables t ON t.id = o.table_id
               LEFT JOIN customer_accounts ca ON o.customer_id = ca.id
               LEFT JOIN customer_profiles cp ON cp.customer_id = ca.id
              WHERE ${conditions.join(' OR ')}`,
            values
        );
        return buildServiceIdentity(rows[0] || {}, fulfillmentType);
    } catch (error) {
        console.error('[ServiceIdentity] Failed to resolve admin label:', error.message);
        return buildServiceIdentity({}, fulfillmentType);
    }
};

const createOrder = async (req, res) => {
    const {
        table_id,
        session_id,
        parent_order_id,
        is_additional_order,
        items,
        client_order_id,
        notes
    } = req.body || {};

    // Ang table/session ay server-side mula sa verified session token — hindi
    // puwedeng i-spoof ng client. Optional ang customer identity para sa
    // manual/guest table orders; required pa rin ito sa virtual takeout.
    const onlineSession = req.customerSession || null;

    if (!onlineSession) {
        return res.status(401).json({
            success: false,
            code: 'AUTH_REQUIRED',
            message: 'A valid table session is required before placing an order.'
        });
    }

    const sessionCustomerId = Number(onlineSession.customerId);
    const hasCustomer =
        Number.isSafeInteger(sessionCustomerId) && sessionCustomerId > 0;
    const isVirtualTakeout =
        String(onlineSession.channel || '').toUpperCase() === 'TAKEOUT' ||
        String(onlineSession.fulfillmentType || '').toUpperCase() === 'TAKEOUT';

    if (isVirtualTakeout && !hasCustomer) {
        return res.status(401).json({
            success: false,
            code: 'AUTH_REQUIRED',
            message: 'Takeout orders require a verified customer session.'
        });
    }

    const tableId = onlineSession.tableId;
    const sessionId = onlineSession.sessionId;
    const parentOrderId = parent_order_id == null ? null : Number(parent_order_id);
    const isAdditional = is_additional_order === true;
    const customerId = hasCustomer ? sessionCustomerId : null;
    // Virtual table (legacy takeout) -> forced TAKEOUT.
    // Physical table (QR scan) -> ang checkout ang pumili ng DINE_IN / TAKEOUT.
    const fulfillmentType = onlineSession.fulfillmentType === 'TAKEOUT'
        ? 'TAKEOUT'
        : (req.body && req.body.fulfillment_type === 'TAKEOUT'
            ? 'TAKEOUT'
            : 'DINE_IN');

    // Special instructions / allergy note. Order-level, max 300 chars.
    const normalizedNotes = notes == null
        ? null
        : String(notes).trim().slice(0, 300) || null;

    const idempotencyKey = req.headers['x-idempotency-key'] || client_order_id;

    const result = await orderService.createOrder({
        tableId,
        sessionId,
        parentOrderId,
        isAdditional,
        items,
        notes: normalizedNotes,
        clientOrderId: idempotencyKey,
        idempotencyKey,
        customerId,
        fulfillmentType
    });

    if (!result.ok) {
        return res.status(result.statusCode || 500).json({
            success: false,
            ...(result.error === 'SESSION_CLOSED' ? { error: result.error } : {}),
            code: result.error || null,
            message: result.message
        });
    }

    if (result.replayed) {
        return res.status(200).json({
            success: true,
            message: 'Order replay handled.',
            data: { order: result.order }
        });
    }

    const eventHub = req.app.get('event_hub');
    if (eventHub) {
        eventHub.emitOrderUpdated({
            order_id: result.order.id,
            session_id: result.order.session_id,
            table_id: result.order.table_id,
            status: result.order.order_status,
            total_amount: result.order.total_amount,
            notes: result.order.notes || null,
            items: result.added_items,
            added_items: isAdditional ? result.added_items : [],
            is_additional_order: isAdditional,
            fulfillment_type: fulfillmentType,
            customer_id: customerId,
            message: fulfillmentType === 'TAKEOUT'
                ? `Takeout order #${result.order.id} updated`
                : `Order #${result.order.id} updated for Table #${result.order.table_id}`
        });

        eventHub.emitStockUpdated({
            order_id: result.order.id,
            session_id: result.order.session_id,
            table_id: result.order.table_id,
            status: result.order.order_status,
            total_amount: result.order.total_amount,
            items: result.added_items,
            added_items: isAdditional ? result.added_items : [],
            is_additional_order: isAdditional,
            fulfillment_type: fulfillmentType,
            customer_id: customerId,
            message: fulfillmentType === 'TAKEOUT'
                ? `Takeout order #${result.order.id} updated`
                : `Order #${result.order.id} updated for Table #${result.order.table_id}`
        });

        if (isAdditional) {
            eventHub.emitAdditionalItemsAdded({
                order_id: result.order.id,
                session_id: result.order.session_id,
                table_id: result.order.table_id,
                status: result.order.order_status,
                total_amount: result.order.total_amount,
                items: result.added_items,
                added_items: result.added_items,
                is_additional_order: isAdditional,
                fulfillment_type: fulfillmentType,
                customer_id: customerId,
                message: fulfillmentType === 'TAKEOUT'
                    ? `Takeout order #${result.order.id} updated`
                    : `Order #${result.order.id} updated for Table #${result.order.table_id}`
            });
        }
    }

    // Background push para sa admin/staff devices. Socket lang ang dating
    // path kapag buhay ang app; ito ang sumasalo kapag naka-background o
    // patay ang app.
    const itemCount = Array.isArray(result.added_items) ? result.added_items.length : 0;
    const totalAmount = Number(result.order.total_amount || 0);
    const notePreview = result.order && result.order.notes
        ? ` • NOTE: ${String(result.order.notes).replace(/\s+/g, ' ').slice(0, 60)}`
        : '';
    const serviceIdentity = await resolveServiceIdentity(pool, {
        orderId: result.order.id,
        sessionId: result.order.session_id,
        customerId,
        fulfillmentType
    });
    const adminServiceLabel = serviceIdentity.label ||
        `Table #${result.order.table_id}`;
    notificationService.sendStaffNotification({
        title: serviceIdentity.isTakeout
            ? `New Takeout Order — ${adminServiceLabel}`
            : (isAdditional
                ? `Additional Order — ${adminServiceLabel}`
                : `New Order — ${adminServiceLabel}`),
        body: `Order #${result.order.id}${itemCount > 0 ? ` • ${itemCount} item(s)` : ''}${totalAmount > 0 ? ` • ₱${totalAmount.toFixed(2)}` : ''}${notePreview}`,
        data: {
            type: isAdditional ? 'additional_order' : 'new_order',
            order_id: result.order.id,
            session_id: result.order.session_id,
            table_id: result.order.table_id,
            fulfillment_type: fulfillmentType,
            customer_name: serviceIdentity.customerName,
            customer_email: serviceIdentity.customerEmail,
            is_additional: isAdditional ? '1' : '0'
        }
    }).catch((pushError) => {
        console.error('[FCM] Failed to send staff new-order notification:', pushError.message);
    });

    // Customer FCM — "order received" notification para sa takeout (kill-app
    // reliable): kahit na naka-background/naka-kill ang app, makakakuha ng
    // notification ang customer na may matching session token.
    // Fire-and-forget: huwag ipila ang response ng order sa FCM latency.
    notificationService.sendCustomerOrderPlacedNotification({
        session_id: result.order.session_id,
        table_id: result.order.table_id,
        order_id: result.order.id,
        fulfillment_type: fulfillmentType,
        is_additional: isAdditional
    }).catch((customerPushError) => {
        console.error(
            '[FCM] Failed to send customer order-placed notification:',
            customerPushError && customerPushError.message ? customerPushError.message : customerPushError
        );
    });

    // Gmail order ticket — para sa Google sign-in takeout lang; hindi ito
    // ipinapadala sa dine-in orders na may Google identity. Best-effort lang;
    // hindi bumabagsak ang order creation kung mag-fail ang email.
    if (customerId && fulfillmentType === 'TAKEOUT') {
        emailService
            .sendOrderTicketEmail({
                customerId,
                orderId: result.order.id,
                isAdditional
            })
            .catch((emailError) => {
                console.error(
                    '[Email] Failed to send order ticket for order ' + result.order.id + ':',
                    emailError && emailError.message ? emailError.message : emailError
                );
            });
    }

    return res.status(201).json({
        success: true,
        message: isAdditional ? 'Additional items added to the parent order.' : 'New order created.',
        data: {
            order: result.order,
            added_items: result.added_items
        }
    });
};
const getOrderById = async (req, res) => {
    try {
        const rawId = req.params.id;
        if (!rawId) {
            return res.status(400).json({ success: false, message: 'Order ID is required.' });
        }

        const cleanIdStr = rawId.toString().replace('#BS-', '').trim();
        const numericId = parseInt(cleanIdStr, 10);
        const validNumericId = !isNaN(numericId) ? numericId : 0;

        let query = `
            SELECT 
                o.id AS order_id,
                o.id,
                o.session_id,
                o.table_id,
                o.parent_order_id,
                CASE
                    WHEN COALESCE(o.is_additional_order, FALSE) OR o.parent_order_id IS NOT NULL
                    THEN 'ADDITIONAL'
                    ELSE 'NEW'
                END AS order_type,
                COALESCE(t.table_number, o.table_id) AS table_number,
                o.total_amount,
                o.total_amount AS grand_total,
                o.order_status,
                o.decline_reason,
                o.created_at,
                o.notes,
                ${billState.readExpression('o')} AS bill_requested_at,
                pay.payment_method,
                pay.amount_due,
                pay.amount_paid,
                pay.change_given,
                pay.discount_type,
                pay.discount_amount,
                pay.created_at AS paid_at,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'item_id', oi.menu_item_id,
                            'menu_item_id', oi.menu_item_id,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price,
                            'price', oi.unit_price,
                            'is_checked', COALESCE(oi.is_checked, FALSE),
                            'checked_at', oi.checked_at,
                            'checked_by', oi.checked_by,
                            'addons', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'addon_id', oia.addon_id,
                                            'name', ma.name,
                                            'price', oia.price
                                        )
                                    )
                                    FROM order_item_addons oia
                                    JOIN menu_addons ma ON oia.addon_id = ma.id
                                    WHERE oia.order_item_id = oi.id
                                ), '[]'::json
                            )
                        )
                    ) FILTER (WHERE oi.id IS NOT NULL), '[]'::json
                ) AS items
            FROM orders o
            LEFT JOIN tables t ON o.table_id = t.id
            LEFT JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN menu_items m ON oi.menu_item_id = m.id
            LEFT JOIN LATERAL (
                SELECT p.payment_method,
                       p.amount_due,
                       p.amount_paid,
                       p.change_given,
                       p.discount_type,
                       p.discount_amount,
                       p.created_at
                  FROM payments p
                 WHERE p.order_id = o.id
                   AND UPPER(p.status) = 'COMPLETED'
                 ORDER BY p.created_at DESC
                 LIMIT 1
            ) pay ON TRUE
            WHERE o.id = $1::int OR o.client_order_id::text = $2
            GROUP BY o.id, t.table_number, pay.payment_method, pay.amount_due,
                     pay.amount_paid, pay.change_given, pay.discount_type,
                     pay.discount_amount, pay.created_at;
        `;

        const { rows } = await pool.query(query, [validNumericId, rawId]);

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        return res.status(200).json({
            success: true,
            data: rows[0],
            order: rows[0]
        });
    } catch (error) {
        console.error('Fetch order by ID error:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to fetch order details.' });
    }
};

const getUnfinishedOrders = async (req, res) => {
    const { table_id } = req.query;
    if (!table_id) {
        return res.status(400).json({ success: false, message: 'table_id is required.' });
    }

    try {
        const query = `
            SELECT 
                o.id AS order_id,
                o.id,
                o.session_id,
                o.table_id,
                o.parent_order_id,
                COALESCE(o.is_additional_order, FALSE) AS is_additional_order,
                COALESCE(t.table_number, o.table_id) AS table_number,
                o.total_amount,
                o.order_status,
                o.created_at,
                o.notes,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'item_id', oi.menu_item_id,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price
                        )
                    ) FILTER (WHERE oi.id IS NOT NULL), '[]'::json
                ) AS items
            FROM orders o
            LEFT JOIN tables t ON o.table_id = t.id
            LEFT JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN menu_items m ON oi.menu_item_id = m.id
            WHERE (o.table_id = $1 OR t.table_number = $1)
              AND o.order_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
              AND o.order_status NOT IN ('CANCELLED', 'DECLINED', 'COMPLETED')
            GROUP BY o.id, t.table_number
            ORDER BY o.created_at DESC;
        `;

        const { rows } = await pool.query(query, [Number(table_id)]);

        return res.status(200).json({
            success: true,
            count: rows.length,
            orders: rows,
            data: rows
        });
    } catch (error) {
        console.error('Fetch unfinished orders error:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to fetch unfinished orders.' });
    }
};

const getTableSessionBill = async (req, res) => {
    const tableId = Number(req.params.table_id);

    if (!Number.isSafeInteger(tableId) || tableId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid table_id is required.'
        });
    }

    try {
        const query = `
            SELECT
                ts.id AS session_id,
                t.id AS table_id,
                t.table_number,
                COALESCE(ts.session_status, 'CLOSED') AS session_status,
                COALESCE(ts.bill_requested_at, NULL) AS bill_requested_at,
                COALESCE(SUM(
                    CASE
                        WHEN EXISTS (
                            SELECT 1
                              FROM payments p
                             WHERE p.order_id = o.id
                               AND UPPER(p.status) = 'COMPLETED'
                        ) THEN 0
                        ELSE o.total_amount
                    END
                ), 0) AS grand_total,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'order_id', o.id,
                            'order_code', '#BS-' || o.id,
                            'status', o.order_status,
                            'order_total', o.total_amount,
                            'parent_order_id', o.parent_order_id,
                            'is_additional_order', COALESCE(o.is_additional_order, FALSE),
                            'notes', o.notes,
                            'bill_requested_at', ${billState.readExpression('o', 'ts.bill_requested_at')},
                            'payment_method', (
                                SELECT p.payment_method
                                  FROM payments p
                                 WHERE p.order_id = o.id
                                   AND UPPER(p.status) = 'COMPLETED'
                                 ORDER BY p.created_at DESC
                                 LIMIT 1
                            ),
                            'paid_at', (
                                SELECT p.created_at
                                  FROM payments p
                                 WHERE p.order_id = o.id
                                   AND UPPER(p.status) = 'COMPLETED'
                                 ORDER BY p.created_at DESC
                                 LIMIT 1
                            ),
                            'is_paid', EXISTS (
                                SELECT 1
                                  FROM payments p
                                 WHERE p.order_id = o.id
                                   AND UPPER(p.status) = 'COMPLETED'
                            ),
                            'time', TO_CHAR(o.created_at, 'HH12:MI AM - Mon DD'),
                            'items', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                                            'quantity', oi.quantity,
                                            'unit_price', oi.unit_price,
                                            'price', (oi.unit_price + COALESCE(
                                                (
                                                    SELECT SUM(oia.price)
                                                    FROM order_item_addons oia
                                                    WHERE oia.order_item_id = oi.id
                                                ), 0
                                            )) * oi.quantity,
                                            'addons', COALESCE(
                                                (
                                                    SELECT JSON_AGG(
                                                        JSON_BUILD_OBJECT(
                                                            'addon_id', oia.addon_id,
                                                            'name', ma.name,
                                                            'price', oia.price
                                                        )
                                                        ORDER BY oia.id
                                                    )
                                                    FROM order_item_addons oia
                                                    JOIN menu_addons ma ON ma.id = oia.addon_id
                                                    WHERE oia.order_item_id = oi.id
                                                ), '[]'::json
                                            )
                                        )
                                    )
                                    FROM order_items oi
                                    LEFT JOIN menu_items m ON m.id = oi.menu_item_id
                                    WHERE oi.order_id = o.id
                                ),
                                '[]'::json
                            )
                        )
                        ORDER BY o.created_at DESC
                    ) FILTER (WHERE o.id IS NOT NULL),
                    '[]'::json
                ) AS orders
            FROM tables t
            LEFT JOIN LATERAL (
                SELECT ts.*
                  FROM table_sessions ts
                 WHERE ts.table_id = t.id
                   AND (
                       UPPER(ts.session_status) IN ('ACTIVE', 'OPEN')
                       -- Kung closed na pero may live (hindi terminal) orders pa,
                       -- ipakita pa rin ito. Walang time window para hindi
                       -- mawala ang bill request sa customer.
                       OR EXISTS (
                           SELECT 1 FROM orders o2
                            WHERE o2.session_id = ts.id
                              AND UPPER(o2.order_status) NOT IN
                                  ('PAID', 'COMPLETED', 'CLOSED', 'SETTLED', 'CANCELLED', 'DECLINED', 'REJECTED')
                       )
                   )
                 ORDER BY
                   -- Unahin ang session na may live orders para hindi mag-blank
                   -- ang bill kahit may bagong empty ACTIVE session.
                   (EXISTS (
                       SELECT 1 FROM orders o2
                        WHERE o2.session_id = ts.id
                          AND o2.order_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
                   )) DESC,
                   CASE WHEN UPPER(ts.session_status) IN ('ACTIVE', 'OPEN') THEN 0 ELSE 1 END,
                   ts.id DESC
                 LIMIT 1
            ) ts ON TRUE
            LEFT JOIN orders o
                ON o.session_id = ts.id
               AND (o.order_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW') AND o.order_status NOT IN ('CANCELLED', 'DECLINED', 'COMPLETED'))
            WHERE t.id = $1::int OR t.table_number = $1::int
            GROUP BY ts.id, ts.session_status, ts.bill_requested_at, t.id, t.table_number;
        `;

        const { rows } = await pool.query(query, [tableId]);

        if (rows.length === 0) {
            return res.status(200).json({
                success: true,
                data: {
                    table_id: tableId,
                    table_number: tableId,
                    grand_total: 0,
                    orders: [],
                    bill_requested_at: null,
                    bill_requested: false,
                    session_bill_requested_at: null,
                    ticket_count: 0,
                    requested_ticket_count: 0,
                    session_id: null,
                    session_status: 'CLOSED'
                }
            });
        }

        if (rows[0].session_id == null) {
            return res.status(200).json({
                success: true,
                data: {
                    ...rows[0],
                    session_id: null,
                    session_status: 'CLOSED',
                    grand_total: 0,
                    orders: [],
                    bill_requested_at: null,
                    bill_requested: false,
                    session_bill_requested_at: null,
                    ticket_count: 0,
                    requested_ticket_count: 0
                }
            });
        }

        return res.status(200).json({
            success: true,
            data: {
                ...rows[0],
                bill_requested: rows[0].bill_requested_at != null,
                session_bill_requested_at: rows[0].bill_requested_at ?? null,
                ticket_count: Array.isArray(rows[0].orders) ? rows[0].orders.length : 0,
                requested_ticket_count: Array.isArray(rows[0].orders)
                    ? rows[0].orders.filter((order) => order && order.bill_requested_at != null).length
                    : 0
            }
        });
    } catch (error) {
        console.error('Fetch table session bill error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to fetch table session bill.'
        });
    }
};

const getOrders = async (req, res) => {
    try {
        const { table_id, session_id, status, all } = req.query;

        let query = `
            SELECT 
                o.id AS order_id,
                o.id,
                o.session_id,
                o.table_id,
                o.parent_order_id,
                CASE
                    WHEN COALESCE(o.is_additional_order, FALSE) OR o.parent_order_id IS NOT NULL
                    THEN 'ADDITIONAL'
                    ELSE 'NEW'
                END AS order_type,
                COALESCE(t.table_number, o.table_id) AS table_number,
                o.total_amount,
                o.total_amount AS grand_total,
                o.order_status,
                o.created_at,
                o.notes,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'item_id', oi.menu_item_id,
                            'menu_item_id', oi.menu_item_id,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price,
                            'price', oi.unit_price,
                            'is_checked', COALESCE(oi.is_checked, FALSE),
                            'checked_at', oi.checked_at,
                            'checked_by', oi.checked_by,
                            'addons', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'addon_id', oia.addon_id,
                                            'name', ma.name,
                                            'price', oia.price
                                        )
                                    )
                                    FROM order_item_addons oia
                                    JOIN menu_addons ma ON oia.addon_id = ma.id
                                    WHERE oia.order_item_id = oi.id
                                ), '[]'::json
                            )
                        )
                    ) FILTER (WHERE oi.id IS NOT NULL), '[]'::json
                ) AS items,
                CASE
                    WHEN UPPER(o.order_status) NOT IN ('PAID', 'COMPLETED', 'CLOSED', 'SETTLED', 'CANCELLED', 'DECLINED', 'REJECTED')
                    THEN ${billState.readExpression('o', 'ts.bill_requested_at')}
                    ELSE NULL
                END AS bill_requested_at,
                CASE
                    WHEN UPPER(ts.session_status) IN ('ACTIVE', 'OPEN')
                    THEN ts.bill_requested_at
                    ELSE NULL
                END AS session_bill_requested_at,
                COALESCE(o.fulfillment_type, 'DINE_IN') AS fulfillment_type,
                o.customer_id,
                ca.email AS customer_email,
                cp.given_name AS customer_given_name,
                cp.family_name AS customer_family_name,
                cp.avatar_url AS customer_avatar_url,
                pay.payment_method,
                pay.amount_due,
                pay.amount_paid,
                pay.change_given,
                pay.discount_type,
                pay.discount_amount,
                pay.created_at AS paid_at
            FROM orders o
            LEFT JOIN tables t ON o.table_id = t.id
            LEFT JOIN table_sessions ts ON o.session_id = ts.id
            LEFT JOIN customer_accounts ca ON o.customer_id = ca.id
            LEFT JOIN customer_profiles cp ON cp.customer_id = ca.id
            LEFT JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN menu_items m ON oi.menu_item_id = m.id
            LEFT JOIN LATERAL (
                SELECT p.payment_method,
                       p.amount_due,
                       p.amount_paid,
                       p.change_given,
                       p.discount_type,
                       p.discount_amount,
                       p.created_at
                  FROM payments p
                 WHERE p.order_id = o.id
                   AND UPPER(p.status) = 'COMPLETED'
                 ORDER BY p.created_at DESC
                 LIMIT 1
            ) pay ON TRUE
        `;

        const conditions = [];
        const values = [];

        if (table_id) {
            values.push(Number(table_id));
            conditions.push(`(o.table_id = $${values.length}::int OR t.table_number = $${values.length}::int)`);
        }

        if (session_id) {
            values.push(Number(session_id));
            conditions.push(`o.session_id = $${values.length}::int`);
        }

        if (status) {
            values.push(status.toUpperCase());
            conditions.push(`UPPER(o.order_status) = $${values.length}`);
        } else if (!all && !table_id && !session_id) {
            conditions.push(`o.order_status NOT IN ('CANCELLED', 'DECLINED', 'COMPLETED')`);
        }

        if (conditions.length > 0) {
            query += ` WHERE ` + conditions.join(' AND ');
        }

        query += ` GROUP BY o.id, t.table_number, ts.session_status, ts.bill_requested_at, ts.closed_at,
                          o.fulfillment_type, o.customer_id, ca.email, cp.given_name, cp.family_name, cp.avatar_url,
                          pay.payment_method, pay.amount_due, pay.amount_paid, pay.change_given,
                          pay.discount_type, pay.discount_amount, pay.created_at
                   ORDER BY o.created_at DESC;`;

        const { rows } = await pool.query(query, values);

        return res.status(200).json({
            success: true,
            count: rows.length,
            data: rows,
            message: 'Orders retrieved successfully.'
        });
    } catch (error) {
        console.error('Fetch orders error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Internal server error.'
        });
    }
};

const getCustomerLiveOrders = async (req, res) => {
    try {
        const { table_id, session_id, order_id } = req.query;

        if (!table_id && !session_id && !order_id) {
            return res.status(400).json({
                success: false,
                message: 'At least table_id, session_id, or order_id is required.'
            });
        }

        let query = `
            SELECT 
                o.id AS order_id,
                o.id,
                o.session_id,
                o.table_id,
                o.parent_order_id,
                CASE
                    WHEN COALESCE(o.is_additional_order, FALSE) OR o.parent_order_id IS NOT NULL
                    THEN 'ADDITIONAL'
                    ELSE 'NEW'
                END AS order_type,
                COALESCE(t.table_number, o.table_id) AS table_number,
                o.total_amount,
                o.total_amount AS grand_total,
                o.order_status,
                o.created_at,
                o.notes,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'item_id', oi.menu_item_id,
                            'menu_item_id', oi.menu_item_id,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price,
                            'price', oi.unit_price,
                            'is_checked', COALESCE(oi.is_checked, FALSE),
                            'checked_at', oi.checked_at,
                            'checked_by', oi.checked_by,
                            'addons', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'addon_id', oia.addon_id,
                                            'name', ma.name,
                                            'price', oia.price
                                        )
                                    )
                                    FROM order_item_addons oia
                                    JOIN menu_addons ma ON oia.addon_id = ma.id
                                    WHERE oia.order_item_id = oi.id
                                ), '[]'::json
                            )
                        )
                    ) FILTER (WHERE oi.id IS NOT NULL), '[]'::json
                ) AS items,
                ${billState.readExpression('o', 'ts.bill_requested_at')} AS bill_requested_at,
                ts.bill_requested_at AS session_bill_requested_at,
                pay.payment_method,
                pay.amount_due,
                pay.amount_paid,
                pay.change_given,
                pay.discount_type,
                pay.discount_amount,
                pay.created_at AS paid_at
            FROM orders o
            LEFT JOIN tables t ON o.table_id = t.id
            LEFT JOIN table_sessions ts
                ON o.session_id = ts.id
               AND UPPER(ts.session_status) IN ('ACTIVE', 'OPEN')
            LEFT JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN menu_items m ON oi.menu_item_id = m.id
            LEFT JOIN LATERAL (
                SELECT p.payment_method,
                       p.amount_due,
                       p.amount_paid,
                       p.change_given,
                       p.discount_type,
                       p.discount_amount,
                       p.created_at
                  FROM payments p
                 WHERE p.order_id = o.id
                   AND UPPER(p.status) = 'COMPLETED'
                 ORDER BY p.created_at DESC
                 LIMIT 1
            ) pay ON TRUE
        `;

        const conditions = [];
        const values = [];

        if (table_id) {
            values.push(Number(table_id));
            conditions.push(`(o.table_id = $${values.length}::int OR t.table_number = $${values.length}::int)`);
        }

        if (session_id) {
            values.push(Number(session_id));
            conditions.push(`o.session_id = $${values.length}::int`);
        }

        if (order_id) {
            values.push(Number(order_id));
            conditions.push(`o.id = $${values.length}::int`);
        }

        conditions.push(`o.order_status NOT IN ('CANCELLED', 'DECLINED', 'COMPLETED')`);

        if (conditions.length > 0) {
            query += ` WHERE ` + conditions.join(' AND ');
        }

        query += ` GROUP BY o.id, t.table_number, ts.bill_requested_at,
                            pay.payment_method, pay.amount_due, pay.amount_paid,
                            pay.change_given, pay.discount_type, pay.discount_amount,
                            pay.created_at
                   ORDER BY o.created_at DESC;`;

        const { rows } = await pool.query(query, values);

        return res.status(200).json({
            success: true,
            count: rows.length,
            data: rows,
            message: 'Customer live orders retrieved successfully.'
        });
    } catch (error) {
        console.error('Fetch customer live orders error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to fetch customer live orders.'
        });
    }
};

/// Phase C: Pinagkasong order history ng customer session — kabilang ang
/// COMPLETED/PAID na orders para hindi mawala ang notification/history kapag
/// nag-settle na ang session (dahil ang /unfinished ay itinatapon na ang COMPLETED).
const getRecentCustomerOrders = async (req, res) => {
    // Route params (secured) ang unahin; query param ang fallback para sa
    // legacy clients. Both ay dumaaan na sa authenticateSessionToken.
    const sessionIdRaw = req.params?.session_id ?? req.query?.session_id;
    const sessionIdNum = Number(sessionIdRaw);
    if (!Number.isSafeInteger(sessionIdNum) || sessionIdNum <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid session_id is required.'
        });
    }

    // Google takeout tokens may carry customer_id. Parishan lahat ng orders
    // ng customer (kahit na ibang session na) para talagang "past orders" ang
    // makikita. QR sessions naman ay session-scoped.
    const claims = req.tableSessionClaims || {};
    const customerId = Number(claims.customer_id);
    const hasCustomerScope =
        Number.isSafeInteger(customerId) && customerId > 0;
    // Mahalaga: isang placeholder lang ($1) ang aktwal na ginagamit sa WHERE.
    // Dati, $2 ang customer-scoped clause pero may unused $1 sa params — kaya
    // PostgreSQL ay nag-throw ng "could not determine data type of parameter $1"
    // at 500 ang Google takeout tickets.
    const whereClause = hasCustomerScope
        ? 'o.customer_id = $1::int'
        : 'o.session_id = $1::int';
    const params = hasCustomerScope ? [customerId] : [sessionIdNum];

    try {
        const query = `
            SELECT 
                o.id AS order_id,
                o.id,
                o.session_id,
                o.table_id,
                o.customer_id,
                o.parent_order_id,
                COALESCE(o.is_additional_order, FALSE) AS is_additional_order,
                CASE
                    WHEN COALESCE(o.is_additional_order, FALSE) OR o.parent_order_id IS NOT NULL
                    THEN 'ADDITIONAL'
                    ELSE 'NEW'
                END AS order_type,
                COALESCE(o.fulfillment_type, 'DINE_IN') AS fulfillment_type,
                COALESCE(t.table_number, o.table_id) AS table_number,
                o.total_amount,
                o.order_status,
                o.decline_reason,
                o.created_at,
                o.notes,
                ${billState.readExpression('o')} AS bill_requested_at,
                pay.payment_method,
                pay.amount_due,
                pay.amount_paid,
                pay.change_given,
                pay.discount_type,
                pay.discount_amount,
                pay.created_at AS paid_at,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'item_id', oi.menu_item_id,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price
                        )
                    ) FILTER (WHERE oi.id IS NOT NULL), '[]'::json
                ) AS items
            FROM orders o
            LEFT JOIN tables t ON o.table_id = t.id
            LEFT JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN menu_items m ON oi.menu_item_id = m.id
            LEFT JOIN LATERAL (
                SELECT p.payment_method,
                       p.amount_due,
                       p.amount_paid,
                       p.change_given,
                       p.discount_type,
                       p.discount_amount,
                       p.created_at
                  FROM payments p
                 WHERE p.order_id = o.id
                   AND UPPER(p.status) = 'COMPLETED'
                 ORDER BY p.created_at DESC
                 LIMIT 1
            ) pay ON TRUE
            WHERE ${whereClause}
            GROUP BY o.id, t.table_number, pay.payment_method, pay.amount_due,
                     pay.amount_paid, pay.change_given, pay.discount_type,
                     pay.discount_amount, pay.created_at
            ORDER BY o.created_at DESC
            LIMIT 50;
        `;

        const { rows } = await pool.query(query, params);

        return res.status(200).json({
            success: true,
            count: rows.length,
            data: rows,
            message: 'Recent customer orders retrieved successfully.'
        });
    } catch (error) {
        console.error('Fetch recent customer orders error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to fetch recent customer orders.'
        });
    }
};

const getSessionOrder = async (req, res) => {
    const sessionId = Number(req.params.session_id);
    const orderId = Number(req.params.order_id);

    if (!Number.isSafeInteger(sessionId) || sessionId <= 0 ||
        !Number.isSafeInteger(orderId) || orderId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Valid session_id and order_id are required.'
        });
    }

    try {
        const { rows } = await pool.query(
            `SELECT
                o.id AS order_id,
                o.session_id,
                o.table_id,
                o.parent_order_id,
                o.total_amount,
                o.order_status,
                o.created_at,
                ${billState.readExpression('o', 'ts.bill_requested_at')} AS bill_requested_at,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', oi.id,
                            'menu_item_id', oi.menu_item_id,
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price,
                            'name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(m.name, 'Item #' || oi.menu_item_id),
                            'addons', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'addon_id', oia.addon_id,
                                            'name', ma.name,
                                            'price', oia.price
                                        )
                                        ORDER BY oia.addon_id
                                    )
                                    FROM order_item_addons oia
                                    JOIN menu_addons ma ON ma.id = oia.addon_id
                                    WHERE oia.order_item_id = oi.id
                                ),
                                '[]'::json
                            )
                        )
                        ORDER BY oi.id
                    ) FILTER (WHERE oi.id IS NOT NULL),
                    '[]'::json
                ) AS items
             FROM orders o
             JOIN table_sessions ts
               ON ts.id = o.session_id
              AND UPPER(ts.session_status) IN ('ACTIVE', 'OPEN')
             LEFT JOIN order_items oi ON oi.order_id = o.id
             LEFT JOIN menu_items m ON m.id = oi.menu_item_id
             WHERE o.id = $1::int
               AND o.session_id = $2::int
             GROUP BY o.id, ts.bill_requested_at`,
            [orderId, sessionId]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Active order not found for this table session.'
            });
        }

        return res.status(200).json({
            success: true,
            data: rows[0]
        });
    } catch (error) {
        console.error('Fetch session order error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to fetch order.'
        });
    }
};

const getSessionOrdersSummary = async (req, res) => {
    const sessionId = Number(req.params.session_id);
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid session_id is required.'
        });
    }

    try {
        const { rows } = await pool.query(
            `SELECT
                o.id AS order_id,
                CASE
                    WHEN COALESCE(o.is_additional_order, FALSE) OR o.parent_order_id IS NOT NULL
                    THEN 'ADDITIONAL'
                    ELSE 'NEW'
                END AS order_type,
                o.order_status,
                o.total_amount,
                o.total_amount AS grand_total,
                o.created_at,
                ${billState.columnExpression('o')} AS bill_requested_at,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'item_id', oi.id,
                            'menu_item_id', oi.menu_item_id,
                            'name', COALESCE(mi.name, 'Item #' || oi.menu_item_id),
                            'item_name', COALESCE(mi.name, 'Item #' || oi.menu_item_id),
                            'quantity', oi.quantity,
                            'unit_price', oi.unit_price,
                            'item_status', o.order_status,
                            'addons', COALESCE(
                                (
                                    SELECT JSON_AGG(
                                        JSON_BUILD_OBJECT(
                                            'addon_id', oia.addon_id,
                                            'name', ma.name,
                                            'price', oia.price
                                        )
                                        ORDER BY oia.id
                                    )
                                    FROM order_item_addons oia
                                    JOIN menu_addons ma ON ma.id = oia.addon_id
                                    WHERE oia.order_item_id = oi.id
                                ), '[]'::json
                            )
                        )
                        ORDER BY oi.id
                    ) FILTER (WHERE oi.id IS NOT NULL),
                    '[]'::json
                ) AS items
             FROM orders o
             LEFT JOIN order_items oi ON oi.order_id = o.id
             LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
             WHERE o.session_id = $1::int
               AND o.order_status NOT IN ('COMPLETED', 'CANCELLED', 'DECLINED')
             GROUP BY o.id
             ORDER BY o.created_at ASC`,
            [sessionId]
        );

        return res.status(200).json({
            success: true,
            count: rows.length,
            orders: rows
        });
    } catch (error) {
        console.error('Fetch session orders summary error:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Failed to fetch orders summary.'
        });
    }
};

const updateOrderStatus = async (req, res) => {
    const { id } = req.params;
    const { status, decline_reason } = req.body;

    // Cap ang decline reason sa column limit (VARCHAR(255)) para hindi bumagsak
    // ang DB at maging consistent ang validation.
    const normalizedDeclineReason = typeof decline_reason === 'string'
        ? decline_reason.trim().slice(0, 255) || null
        : decline_reason;

    const validStatuses = [
        'PENDING', 'PREPARING', 'READY', 'SERVED',
        'COMPLETED', 'PAID', 'CANCELLED', 'DECLINED'
    ];

    const formattedStatus = status?.toUpperCase();

    if (!formattedStatus || !validStatuses.includes(formattedStatus)) {
        return res.status(400).json({
            success: false,
            message: `Invalid status. Allowed values: ${validStatuses.join(', ')}`
        });
    }

    if (formattedStatus === 'DECLINED' && !(normalizedDeclineReason?.trim())) {
        return res.status(400).json({
            success: false,
            message: 'decline_reason is required when declining an order.'
        });
    }

    const eventHub = req.app.get('event_hub');

    try {
        const result = await orderService.updateOrderStatus(Number(id), formattedStatus, normalizedDeclineReason);

        if (result.notFound) {
            return res.status(404).json({
                success: false,
                message: 'Order not found.'
            });
        }

        if (result && result.ok === false) {
            // Halimbawa: invalid status transition (PENDING -> SERVED nang diretso).
            return res.status(result.statusCode || 409).json({
                success: false,
                message: result.message || 'Invalid order status transition.'
            });
        }

        if (eventHub) {
            try {
                eventHub.emitOrderStatusUpdated({
                    order_id: result.order.id,
                    session_id: result.order.session_id,
                    table_id: result.order.table_id,
                    parent_order_id: result.order.parent_order_id ?? null,
                    is_additional_order: result.order.is_additional_order ?? null,
                    status: result.order.order_status,
                    decline_reason: result.order.decline_reason,
                    event_type: 'status',
                    status_changed_at: new Date().toISOString(),
                    message: `Order #${result.order.id} status is now ${result.order.order_status}`
                });
                if (result.sessionClosed) {
                    eventHub.emitTableSessionClosed({
                        session_id: result.order.session_id,
                        table_id: result.order.table_id,
                        status: 'COMPLETED',
                        event_type: 'session_closed',
                        status_changed_at: new Date().toISOString(),
                        message: `Order #${result.order.id} settled. Table session #${result.order.session_id} closed.`
                    });
                }
            } catch (emitError) {
                console.error('⚠️ [OrderStatus] Failed to emit order.status.updated event:', emitError?.message);
            }

            if (result.shouldRestock) {
                eventHub.emitStockUpdated({
                    order_id: result.order.id,
                    message: `Stocks refilled after Order #${result.order.id} was declined.`
                });
            }
        }

        if (result.previousStatus !== result.order.order_status) {
            // Best-effort at hindi hinihintay: huwag i-block ang status response
            // sa FCM network call. Naka-log pa rin ang resulta.
            notificationService
                .sendOrderStatusNotification({
                    session_id: result.order.session_id,
                    table_id: result.order.table_id,
                    order_id: result.order.id,
                    status: result.order.order_status
                })
                .then((pushResult) => {
                    if (pushResult.sent > 0) {
                        console.log(`[FCM] Push sent for Order #${result.order.id} (${result.order.order_status})`);
                    }
                })
                .catch((pushError) => {
                    console.error('[FCM] Failed to send order status notification:', pushError.message);
                });
        }

        return res.status(200).json({
            success: true,
            message: `Order #${id} status updated to ${formattedStatus}.`,
            data: result.order
        });
    } catch (error) {
        console.error('Update status error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Internal server error.'
        });
    }
};

const processOrderPayment = async (req, res) => {
    const { id } = req.params;
    const {
        payment_method,
        amount_paid,
        gcash_reference_no,
        discount_type = 'NONE',
        customer_name,
        id_number
    } = req.body;

    const cashier_id = req.user?.id || null;

    if (!payment_method || amount_paid === undefined) {
        return res.status(400).json({
            success: false,
            message: 'payment_method and amount_paid are required.'
        });
    }

    const eventHub = req.app.get('event_hub');

    try {
        const paymentResult = await paymentService.processOrderPayment({
            orderId: Number(id),
            payment_method,
            amount_paid,
            gcash_reference_no,
            discount_type,
            customer_name,
            id_number,
            cashier_id,
            eventHub
        });

        if (!paymentResult.ok) {
            const statusCode = paymentResult.error === 'ORDER_NOT_FOUND' ? 404
                : paymentResult.error === 'ALREADY_PAID'
                    ? 409
                    : ['INVALID_PAYMENT_METHOD', 'INVALID_DISCOUNT', 'INVALID_ORDER_STATUS', 'INSUFFICIENT_PAYMENT'].includes(paymentResult.error)
                        ? 400
                        : 500;

            return res.status(statusCode).json({
                success: false,
                message: paymentResult.message
            });
        }

        if (eventHub) {
            try {
                const paidOrder = paymentResult.order || {};
                eventHub.emitOrderPaid({
                    order_id: paidOrder.id,
                    session_id: paidOrder.session_id,
                    table_id: paidOrder.table_id,
                    parent_order_id: paidOrder.parent_order_id ?? null,
                    is_additional_order: paidOrder.is_additional_order ?? null,
                    // Actual status: PENDING/PREPARING/READY kung early payment,
                    // COMPLETED lang kapag SERVED na bago bayaran.
                    status: paidOrder.order_status,
                    order_status: paidOrder.order_status,
                    payment_method: paymentResult.payment?.payment_method ?? null,
                    amount_paid: paymentResult.payment?.amount_paid ?? null,
                    change_given: paymentResult.payment?.change_given ?? null,
                    discount_type: paymentResult.discount_breakdown?.discount_type ?? null,
                    discount_amount: paymentResult.discount_breakdown?.discount_applied ?? null,
                    paid_at: paymentResult.payment?.created_at ?? new Date().toISOString(),
                    event_type: 'paid',
                    status_changed_at: new Date().toISOString(),
                    message: `Order #${paidOrder.id} has been paid.`
                });
            } catch (emitError) {
                console.error('⚠️ [Payment] Failed to emit order.paid event:', emitError?.message);
            }
        }

        return res.status(200).json({
            success: true,
            message: `Order #${id} paid successfully with ${paymentResult.discount_breakdown.discount_type} discount applied.`,
            data: {
                order: paymentResult.order,
                payment: paymentResult.payment,
                discount_breakdown: paymentResult.discount_breakdown
            }
        });
    } catch (error) {
        console.error('Payment processing error:', error.message);
        console.error('❌ Payment processing error stack:', error?.stack || error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Internal server error.'
        });
    }
};


const getDailySalesReport = async (req, res) => {
    try {
        const { period = 'today', start_date, end_date } = req.query;
        let dateCondition = "created_at::date = CURRENT_DATE";
        let groupBy = "TO_CHAR(created_at, 'YYYY-MM-DD')";
        let queryParams = [];

        if (period === 'monthly' && start_date && end_date) {
            dateCondition = "created_at::date BETWEEN $1 AND $2";
            queryParams = [start_date, end_date];
            groupBy = "TO_CHAR(created_at, 'YYYY-MM-DD')";
        } else if (period === 'monthly') {
            dateCondition = "DATE_TRUNC('month', created_at) = DATE_TRUNC('month', CURRENT_DATE)";
            groupBy = "TO_CHAR(created_at, 'YYYY-MM-DD')";
        } else if (period === 'yearly' && start_date && end_date) {
            dateCondition = "created_at::date BETWEEN $1 AND $2";
            queryParams = [start_date, end_date];
            groupBy = "TO_CHAR(created_at, 'YYYY-MM')";
        } else if (period === 'yearly') {
            dateCondition = "DATE_TRUNC('year', created_at) = DATE_TRUNC('year', CURRENT_DATE)";
            groupBy = "TO_CHAR(created_at, 'YYYY-MM')";
        } else if (period === 'custom' && start_date && end_date) {
            dateCondition = "created_at::date BETWEEN $1 AND $2";
            queryParams = [start_date, end_date];
            groupBy = "TO_CHAR(created_at, 'YYYY-MM-DD')";
        }

        const query = `
            SELECT 
                COUNT(id) AS total_transactions,
                COALESCE(SUM(amount_due), 0) AS gross_sales,
                COALESCE(SUM(CASE WHEN payment_method = 'CASH' THEN amount_due ELSE 0 END), 0) AS cash_sales,
                COALESCE(SUM(CASE WHEN payment_method = 'GCASH' THEN amount_due ELSE 0 END), 0) AS gcash_sales
            FROM payments
            WHERE status = 'COMPLETED' 
              AND ${dateCondition};
        `;

        const { rows } = await pool.query(query, queryParams);

        let graphQuery = `
            SELECT 
                ${groupBy} AS label,
                COALESCE(SUM(amount_due), 0) AS total_sales
            FROM payments
            WHERE status = 'COMPLETED' 
              AND ${dateCondition}
            GROUP BY ${groupBy}
            ORDER BY label ASC;
        `;
        let graphRes = await pool.query(graphQuery, queryParams);

        if (graphRes.rows.length === 0 && parseFloat(rows[0].gross_sales) > 0) {
            graphRes.rows = [{
                label: start_date || new Date().toISOString().split('T')[0],
                total_sales: parseFloat(rows[0].gross_sales)
            }];
        }

        const topDishesQuery = `
            SELECT 
                m.name,
                SUM(oi.quantity)::int AS quantity,
                COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric AS revenue
            FROM order_items oi
            JOIN orders o ON o.id = oi.order_id
            JOIN payments p ON p.order_id = o.id
            JOIN menu_items m ON m.id = oi.menu_item_id
            WHERE p.status = 'COMPLETED' 
              AND ${dateCondition.replace(/created_at/g, 'p.created_at')}
            GROUP BY m.id, m.name
            ORDER BY quantity DESC, revenue DESC
            LIMIT 5;
        `;
        
        let topDishesRes;
        try {
            topDishesRes = await pool.query(topDishesQuery, queryParams);
        } catch (err) {
            const fallbackTopQuery = `
                SELECT 
                    m.name,
                    SUM(oi.quantity)::int AS quantity,
                    COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric AS revenue
                FROM order_items oi
                JOIN orders o ON o.id = oi.order_id
                JOIN menu_items m ON m.id = oi.menu_item_id
                WHERE o.order_status = 'COMPLETED'
                GROUP BY m.id, m.name
                ORDER BY quantity DESC, revenue DESC
                LIMIT 5;
            `;
            topDishesRes = await pool.query(fallbackTopQuery);
        }

        return res.status(200).json({
            success: true,
            data: {
                period: period,
                total_transactions: parseInt(rows[0].total_transactions, 10),
                gross_sales: parseFloat(rows[0].gross_sales),
                cash_sales: parseFloat(rows[0].cash_sales),
                gcash_sales: parseFloat(rows[0].gcash_sales),
                chart_breakdown: graphRes.rows,
                top_items: topDishesRes.rows
            },
            message: 'Sales analytics generated successfully.'
        });
    } catch (error) {
        console.error('Sales report error:', error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

const cancelOrder = async (req, res) => {
    const { id } = req.params;

    const result = await orderService.cancelOrder(Number(id));

    if (!result.ok) {
        const statusCode = result.error === 'ORDER_NOT_FOUND' ? 404 : 400;
        return res.status(statusCode).json({
            success: false,
            message: result.message
        });
    }

    const eventHub = req.app.get('event_hub');
    if (eventHub) {
        eventHub.emitOrderCancelled({
            order_id: result.order.id,
            session_id: result.order.session_id,
            table_id: result.order.table_id,
            parent_order_id: result.order.parent_order_id ?? null,
            is_additional_order: result.order.is_additional_order ?? null,
            status: result.order.order_status,
            event_type: 'cancelled',
            status_changed_at: new Date().toISOString(),
            message: `Order #${result.order.id} has been cancelled.`
        });

        eventHub.emitStockUpdated({
            order_id: result.order.id,
            message: `Stocks refilled after Order #${result.order.id} cancellation.`
        });
    }

    return res.status(200).json({
        success: true,
        message: `Order #${id} has been successfully cancelled and items were restocked.`,
        data: result.order
    });
};
const cancelTableSession = async (req, res) => {
    const { session_id } = req.params;
    const client = await pool.connect();

    const eventHub = req.app.get('event_hub');

    try {
        await client.query('BEGIN');

        const sessionResult = await client.query(
            "SELECT * FROM table_sessions WHERE id = $1::int AND UPPER(session_status) IN ('ACTIVE', 'OPEN')",
            [session_id]
        );

        if (sessionResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'Active table session not found.'
            });
        }

        const session = sessionResult.rows[0];

        await client.query(
            `UPDATE orders 
             SET order_status = 'CANCELLED' 
             WHERE session_id = $1::int 
               AND (order_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW') AND order_status NOT IN ('CANCELLED', 'DECLINED', 'COMPLETED'))`,
            [session_id]
        );

        const updatedSessionResult = await client.query(
            `UPDATE table_sessions 
             SET session_status = 'CLOSED', 
                 closed_at = CURRENT_TIMESTAMP,
                 bill_requested_at = NULL
             WHERE id = $1::int
             RETURNING *`,
            [session_id]
        );

        await client.query('COMMIT');

        if (eventHub) {
            eventHub.emitSessionCancelled({
                session_id: session.id,
                table_id: session.table_id,
                status: 'CANCELLED',
                event_type: 'session_cancelled',
                status_changed_at: new Date().toISOString(),
                message: `Table session #${session.id} has been closed and associated active orders cancelled.`
            });
        }

        try {
            await pool.query(
                'DELETE FROM customer_fcm_tokens WHERE session_id = $1::int',
                [session.id]
            );
        } catch (fcmCleanupError) {
            console.error('[FCM] Failed to remove tokens for closed session:', fcmCleanupError.message);
        }

        return res.status(200).json({
            success: true,
            message: `Table session #${session_id} has been successfully closed.`,
            data: updatedSessionResult.rows[0]
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Cancel table session error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Internal server error.'
        });
    } finally {
        client.release();
    }
};

const requestBill = async (req, res) => {
    const body = req.body || {};
    const rawSessionId = req.params.session_id ?? body.session_id ?? null;
    const rawTableId = req.params.table_id ?? body.table_id ?? null;
    const sessionId = rawSessionId == null ? null : Number(rawSessionId);
    const requestedTableId = rawTableId == null ? null : Number(rawTableId);

    if ((sessionId === null && requestedTableId === null) ||
        (sessionId !== null && (!Number.isSafeInteger(sessionId) || sessionId <= 0)) ||
        (requestedTableId !== null && (!Number.isSafeInteger(requestedTableId) || requestedTableId <= 0))) {
        return res.status(400).json({
            success: false,
            message: 'A valid session_id or table_id is required to request bill.'
        });
    }

    const eventHub = req.app.get('event_hub');
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const activeSessionQuery = sessionId !== null
            ? `SELECT id, table_id, bill_requested_at
               FROM table_sessions
               WHERE id = $1::int
                 AND UPPER(session_status) IN ('ACTIVE', 'OPEN')
                 ${requestedTableId !== null ? 'AND table_id = $2::int' : ''}`
            : `SELECT id, table_id, bill_requested_at
               FROM table_sessions
               WHERE table_id = $1::int
                 AND UPPER(session_status) IN ('ACTIVE', 'OPEN')
               ORDER BY id DESC
               LIMIT 1`;

        const params = sessionId !== null
            ? (requestedTableId !== null ? [sessionId, requestedTableId] : [sessionId])
            : [requestedTableId];
        const sessionRes = await client.query(`${activeSessionQuery} FOR UPDATE`, params);

        if (sessionRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'No active session found for this session or table.'
            });
        }

        const activeSession = sessionRes.rows[0];
        const tableId = Number(activeSession.table_id);

        // Option A: kung bayad na ang lahat ng active orders sa session,
        // wala nang bill na dapat i-request.
        const unpaidActiveRes = await client.query(
            `SELECT COUNT(*) AS count
               FROM orders o
              WHERE o.session_id = $1::int
                AND UPPER(o.order_status) IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
                AND NOT EXISTS (
                    SELECT 1
                      FROM payments p
                     WHERE p.order_id = o.id
                       AND UPPER(p.status) = 'COMPLETED'
                )`,
            [activeSession.id]
        );

        if (parseInt(unpaidActiveRes.rows[0].count, 10) === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                message: 'All active tickets in this session are already paid. A new bill request is not allowed.'
            });
        }

        const previousRequestedAt = activeSession.bill_requested_at;
        const newOrderRes = await client.query(
            `SELECT EXISTS (
                 SELECT 1
                 FROM orders
                 WHERE session_id = $1::int
                   AND UPPER(order_status) IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
                   AND created_at > (
                       SELECT bill_requested_at
                       FROM table_sessions
                       WHERE id = $1::int
                   )
             ) AS has_new_order`,
            [activeSession.id]
        );
        const alreadyRequested = previousRequestedAt != null && !newOrderRes.rows[0].has_new_order;

        let billRequestedAt = previousRequestedAt;
        if (!alreadyRequested) {
            const updatedSession = await client.query(
                `UPDATE table_sessions
                 SET last_active_at = clock_timestamp(),
                     bill_requested_at = clock_timestamp()
                 WHERE id = $1::int
                   AND UPPER(session_status) IN ('ACTIVE', 'OPEN')
                 RETURNING bill_requested_at`,
                [activeSession.id]
            );
            billRequestedAt = updatedSession.rows[0].bill_requested_at;
        }

        const billSummaryQuery = `
            SELECT 
                COUNT(o.id) AS total_orders,
                COALESCE(SUM(o.total_amount), 0) AS grand_total
            FROM orders o
            WHERE o.session_id = $1::int
              AND o.order_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
              AND NOT EXISTS (
                  SELECT 1
                    FROM payments p
                   WHERE p.order_id = o.id
                     AND UPPER(p.status) = 'COMPLETED'
              );
        `;

        const billSummaryRes = await client.query(billSummaryQuery, [activeSession.id]);
        const summary = billSummaryRes.rows[0];

        const unservedRes = await client.query(
            `SELECT id, COALESCE(order_status, 'PENDING') AS order_status
               FROM orders
              WHERE session_id = $1::int
                AND UPPER(order_status) IN ('PENDING', 'PREPARING', 'READY', 'NEW')`,
            [activeSession.id]
        );
        const unservedOrders = unservedRes.rows;

        let markedTicketCount = 0;
        if (billState.isAvailable()) {
            const marked = await client.query(
                `UPDATE orders
                    SET bill_requested_at = COALESCE(bill_requested_at, clock_timestamp())
                  WHERE session_id = $1::int
                    AND UPPER(order_status) IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'NEW')
                    AND NOT EXISTS (
                        SELECT 1
                          FROM payments p
                         WHERE p.order_id = orders.id
                           AND UPPER(p.status) = 'COMPLETED'
                    )`,
                [activeSession.id]
            );
            markedTicketCount = marked.rowCount;
        }

        const grandTotal = parseFloat(summary.grand_total);
        const totalOrders = parseInt(summary.total_orders, 10);
        const serviceIdentity = await resolveServiceIdentity(client, {
            sessionId: activeSession.id,
            tableId
        });
        await client.query('COMMIT');

        const billServiceLabel = serviceIdentity.label || `Table #${tableId}`;

        if (!alreadyRequested && eventHub) {
            try {
                eventHub.emitBillRequested({
                    table_id: tableId,
                    session_id: activeSession.id,
                    bill_requested_at: billRequestedAt,
                    bill_status: 'REQUESTED',
                    total_orders: totalOrders,
                    grand_total: grandTotal,
                    requested_at: billRequestedAt,
                    fulfillment_type: serviceIdentity.isTakeout ? 'TAKEOUT' : 'DINE_IN',
                    customer_name: serviceIdentity.customerName,
                    customer_email: serviceIdentity.customerEmail,
                    message: `${billServiceLabel} requested bill out. Total: ₱${grandTotal.toFixed(2)}`
                });
            } catch (emitError) {
                console.error('Bill request event emit error:', emitError.message);
            }
        }

        if (!alreadyRequested) {
            notificationService.sendStaffNotification({
                title: `Bill Requested — ${billServiceLabel}`,
                body: serviceIdentity.isTakeout
                    ? `Takeout order • Grand total ₱${grandTotal.toFixed(2)} • ${totalOrders} order(s)`
                    : `Grand total ₱${grandTotal.toFixed(2)} • ${totalOrders} order(s)`,
                data: {
                    type: 'bill_requested',
                    session_id: activeSession.id,
                    table_id: tableId,
                    fulfillment_type: serviceIdentity.isTakeout ? 'TAKEOUT' : 'DINE_IN',
                    customer_name: serviceIdentity.customerName,
                    customer_email: serviceIdentity.customerEmail,
                    grand_total: grandTotal.toFixed(2),
                    scope: 'session'
                }
            }).catch((pushError) => {
                console.error('[FCM] Failed to send staff bill-request notification:', pushError.message);
            });
        }

        const responseData = {
            table_id: tableId,
            session_id: activeSession.id,
            total_orders: totalOrders,
            grand_total: grandTotal.toFixed(2),
            bill_requested_at: billRequestedAt,
            bill_status: 'REQUESTED',
            already_requested: alreadyRequested,
            marked_ticket_count: markedTicketCount,
            all_orders_served: unservedOrders.length === 0,
            unserved_orders: unservedOrders
        };

        return res.status(200).json({
            success: true,
            message: alreadyRequested
                ? `Bill has already been requested for ${billServiceLabel}.`
                : `Bill request sent successfully for ${billServiceLabel}.`,
            data: responseData
        });

    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('Bill request rollback error:', rollbackError.message);
        }
        console.error('Request bill error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to process bill request.'
        });
    } finally {
        client.release();
    }
};

const requestOrderBill = async (req, res) => {
    const orderId = Number(req.params.order_id);
    const rawSessionId = req.params.session_id ?? (req.body && req.body.session_id != null ? req.body.session_id : null);
    const sessionId = rawSessionId == null ? null : Number(rawSessionId);

    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid order_id is required to request a bill.'
        });
    }

    if (sessionId !== null && (!Number.isSafeInteger(sessionId) || sessionId <= 0)) {
        return res.status(400).json({
            success: false,
            message: 'A valid session_id is required to request a bill.'
        });
    }

    if (!billState.isAvailable()) {
        return res.status(503).json({
            success: false,
            message: 'Per-ticket bill requests are temporarily unavailable. Please try again shortly.'
        });
    }

    const eventHub = req.app.get('event_hub');
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const params = sessionId !== null ? [orderId, sessionId] : [orderId];
        const orderRes = await client.query(
            `SELECT o.id, o.session_id, o.table_id, o.parent_order_id, o.order_status,
                    o.bill_requested_at, ts.session_status
               FROM orders o
               JOIN table_sessions ts ON ts.id = o.session_id
              WHERE o.id = $1::int
                ${sessionId !== null ? 'AND o.session_id = $2::int' : ''}
              FOR UPDATE OF o`,
            params
        );

        if (orderRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'Order not found for this table session.'
            });
        }

        const order = orderRes.rows[0];

        if (!['ACTIVE', 'OPEN'].includes(String(order.session_status || '').toUpperCase())) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                message: 'This table session is already closed.'
            });
        }

        const ticketRootId = Number(order.parent_order_id ?? order.id);

        // Option A: bayad na ang ticket — hindi na ito pwedeng mag-request ng
        // bagong bill kahit active pa ang kitchen status.
        const paidRes = await client.query(
            `SELECT p.id
               FROM payments p
               JOIN orders o ON o.id = p.order_id
              WHERE (o.id = $1::int OR o.parent_order_id = $1::int)
                AND UPPER(p.status) = 'COMPLETED'
              LIMIT 1`,
            [ticketRootId]
        );

        if (paidRes.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                message: `Ticket #${ticketRootId} is already paid. A new bill request is not allowed.`
            });
        }

        if (['COMPLETED', 'CANCELLED', 'DECLINED', 'PAID'].includes(String(order.order_status || '').toUpperCase())) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                message: 'This ticket can no longer request a bill.'
            });
        }

        const updated = await client.query(
            `UPDATE orders
                SET bill_requested_at = COALESCE(bill_requested_at, clock_timestamp())
              WHERE session_id = $1::int
                AND (id = $2::int OR parent_order_id = $2::int)
              RETURNING id, bill_requested_at`,
            [order.session_id, ticketRootId]
        );

        const ticketRow = updated.rows.find((row) => Number(row.id) === ticketRootId) || updated.rows[0];
        const billRequestedAt = ticketRow ? ticketRow.bill_requested_at : null;
        const alreadyRequested = order.bill_requested_at != null;
        const serviceIdentity = await resolveServiceIdentity(client, {
            orderId: ticketRootId,
            sessionId: order.session_id,
            tableId: order.table_id
        });
        const billServiceLabel = serviceIdentity.label || `Table #${order.table_id}`;

        const totalsRes = await client.query(
            `SELECT COALESCE(SUM(total_amount), 0) AS ticket_total
               FROM orders
              WHERE session_id = $1::int
                AND (id = $2::int OR parent_order_id = $2::int)
                AND UPPER(order_status) NOT IN ('CANCELLED', 'DECLINED')`,
            [order.session_id, ticketRootId]
        );

        const unservedRes = await client.query(
            `SELECT id, COALESCE(order_status, 'PENDING') AS order_status
               FROM orders
              WHERE session_id = $1::int
                AND UPPER(order_status) IN ('PENDING', 'PREPARING', 'READY', 'NEW')`,
            [order.session_id]
        );

        await client.query('COMMIT');

        const ticketTotal = parseFloat(totalsRes.rows[0] ? totalsRes.rows[0].ticket_total : 0);
        const unservedOrders = unservedRes.rows;

        if (!alreadyRequested && eventHub) {
            try {
                eventHub.emitBillRequested({
                    order_id: ticketRootId,
                    ticket_order_id: ticketRootId,
                    table_id: order.table_id,
                    session_id: order.session_id,
                    bill_requested_at: billRequestedAt,
                    bill_status: 'REQUESTED',
                    scope: 'ticket',
                    total_orders: updated.rows.length,
                    grand_total: ticketTotal,
                    requested_at: billRequestedAt,
                    fulfillment_type: serviceIdentity.isTakeout ? 'TAKEOUT' : 'DINE_IN',
                    customer_name: serviceIdentity.customerName,
                    customer_email: serviceIdentity.customerEmail,
                    message: `${billServiceLabel} requested bill out. Total: ₱${ticketTotal.toFixed(2)}`
                });
            } catch (emitError) {
                console.error('Ticket bill request event emit error:', emitError.message);
            }
        }

        if (!alreadyRequested) {
            notificationService.sendStaffNotification({
                title: `Bill Requested — ${billServiceLabel}`,
                body: serviceIdentity.isTakeout
                    ? `Takeout order • ₱${ticketTotal.toFixed(2)}`
                    : `Ticket #${ticketRootId} • ₱${ticketTotal.toFixed(2)}`,
                data: {
                    type: 'bill_requested',
                    order_id: ticketRootId,
                    session_id: order.session_id,
                    table_id: order.table_id,
                    fulfillment_type: serviceIdentity.isTakeout ? 'TAKEOUT' : 'DINE_IN',
                    customer_name: serviceIdentity.customerName,
                    customer_email: serviceIdentity.customerEmail,
                    grand_total: ticketTotal.toFixed(2),
                    scope: 'ticket'
                }
            }).catch((pushError) => {
                console.error('[FCM] Failed to send staff ticket-bill notification:', pushError.message);
            });
        }

        return res.status(200).json({
            success: true,
            message: alreadyRequested
                ? `Bill has already been requested for ticket #${ticketRootId}.`
                : `Bill request sent successfully for ticket #${ticketRootId}.`,
            data: {
                order_id: ticketRootId,
                session_id: order.session_id,
                table_id: order.table_id,
                bill_requested_at: billRequestedAt,
                bill_status: 'REQUESTED',
                ticket_total: ticketTotal.toFixed(2),
                ticket_order_ids: updated.rows.map((row) => row.id),
                already_requested: alreadyRequested,
                all_orders_served: unservedOrders.length === 0,
                unserved_orders: unservedOrders
            }
        });
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            console.error('Ticket bill request rollback error:', rollbackError.message);
        }
        console.error('Ticket bill request error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to process ticket bill request.'
        });
    } finally {
        client.release();
    }
};

const reopenOrderBill = async (req, res) => {
    const orderId = Number(req.params.order_id);

    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid order_id is required.'
        });
    }

    if (!billState.isAvailable()) {
        return res.status(503).json({
            success: false,
            message: 'Per-ticket bill state is temporarily unavailable.'
        });
    }

    const eventHub = req.app.get('event_hub');

    try {
        const orderRes = await pool.query(
            `SELECT id, parent_order_id, session_id, table_id
               FROM orders
              WHERE id = $1::int`,
            [orderId]
        );

        if (orderRes.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Order not found.'
            });
        }

        const order = orderRes.rows[0];
        const ticketRootId = Number(order.parent_order_id ?? order.id);

        // Option A: bawal i-reopen ang bayad nang ticket. Kahit PREPARING pa
        // ito sa kitchen, settled na ang bayad — kailangang bagong order.
        const paidRes = await pool.query(
            `SELECT p.id
               FROM payments p
               JOIN orders o ON o.id = p.order_id
              WHERE (o.id = $1::int OR o.parent_order_id = $1::int)
                AND UPPER(p.status) = 'COMPLETED'
              LIMIT 1`,
            [ticketRootId]
        );

        if (paidRes.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: `Ticket #${ticketRootId} is already paid. Reopening the bill is not allowed.`
            });
        }

        const cleared = await pool.query(
            `UPDATE orders
                SET bill_requested_at = NULL
              WHERE id = $1::int OR parent_order_id = $1::int
              RETURNING id`,
            [ticketRootId]
        );

        // Keep the legacy session-level marker consistent: only clear it when
        // no other ticket in the session is still waiting for a bill.
        if (order.session_id != null) {
            const remaining = await pool.query(
                `SELECT COUNT(*) AS count
                   FROM orders
                  WHERE session_id = $1::int
                    AND bill_requested_at IS NOT NULL`,
                [order.session_id]
            );
            if (parseInt(remaining.rows[0].count, 10) === 0) {
                await pool.query(
                    `UPDATE table_sessions
                        SET bill_requested_at = NULL
                      WHERE id = $1::int`,
                    [order.session_id]
                );
            }
        }

        if (eventHub) {
            try {
                eventHub.emitBillReopened({
                    order_id: ticketRootId,
                    table_id: order.table_id,
                    session_id: order.session_id,
                    scope: 'ticket',
                    status_changed_at: new Date().toISOString(),
                    message: `Ordering reopened for ticket #${ticketRootId}.`
                });
            } catch (emitError) {
                console.error('Bill reopen event emit error:', emitError.message);
            }
        }

        return res.status(200).json({
            success: true,
            message: `Ordering reopened for ticket #${ticketRootId}.`,
            data: {
                order_id: ticketRootId,
                session_id: order.session_id,
                table_id: order.table_id,
                reopened_order_ids: cleared.rows.map((row) => row.id)
            }
        });
    } catch (error) {
        console.error('Reopen ticket bill error:', error.message);
        return res.status(500).json({
            success: false,
            message: error.message || 'Failed to reopen ordering for this ticket.'
        });
    }
};

const updateItemStock = async (req, res) => {
    const { id } = req.params;
    const { stock_quantity, adjustment_type = 'MANUAL_ADJUSTMENT', notes } = req.body;
    const userId = req.user?.id || null;

    if (stock_quantity === undefined || isNaN(Number(stock_quantity)) || Number(stock_quantity) < 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid non-negative stock_quantity is required.'
        });
    }

    const client = await pool.connect();
    const eventHub = req.app.get('event_hub');

    try {
        await client.query('BEGIN');

        const itemRes = await client.query(
            'SELECT id, name, stock_quantity, low_stock_threshold FROM menu_items WHERE id = $1::int FOR UPDATE',
            [id]
        );

        if (itemRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Menu item not found.' });
        }

        const currentItem = itemRes.rows[0];
        const previousQuantity = currentItem.stock_quantity ?? 50;
        const newQuantity = Number(stock_quantity);
        const isAvailable = newQuantity > 0;

        const updateRes = await client.query(
            `UPDATE menu_items 
             SET stock_quantity = $1::int, is_available = $2::boolean 
             WHERE id = $3::int 
             RETURNING id, name, stock_quantity, is_available`,
            [newQuantity, isAvailable, id]
        );

        await client.query(
            `INSERT INTO inventory_logs (menu_item_id, user_id, previous_quantity, new_quantity, adjustment_type, notes)
             VALUES ($1::int, $2::int, $3::int, $4::int, $5, $6)`,
            [id, userId, previousQuantity, newQuantity, adjustment_type.toUpperCase(), notes || null]
        );

        await client.query('COMMIT');

        if (eventHub) {
            eventHub.emitStockUpdated({
                item_id: id,
                stock_quantity: newQuantity,
                is_available: isAvailable,
                message: `Stock updated for ${currentItem.name}`
            });
        }

        const lowStockThreshold = Number(currentItem.low_stock_threshold ?? 10);
        const becameLow =
            (previousQuantity > lowStockThreshold && newQuantity <= lowStockThreshold) ||
            (previousQuantity > 0 && newQuantity <= 0);

        if (becameLow) {
            notificationService.sendStaffNotification({
                title: newQuantity <= 0 ? 'Out of Stock' : 'Low Stock',
                body: `${currentItem.name}${newQuantity <= 0 ? ' is out of stock' : ` is down to ${newQuantity} left`}`,
                data: {
                    type: 'low_stock',
                    item_id: id,
                    item_name: currentItem.name,
                    stock_quantity: newQuantity,
                    low_stock_threshold: lowStockThreshold
                }
            }).catch((pushError) => {
                console.error('[FCM] Failed to send staff low-stock notification:', pushError.message);
            });
        }

        return res.status(200).json({
            success: true,
            message: `Stock updated successfully for ${currentItem.name}.`,
            data: updateRes.rows[0]
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Update item stock error:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to update stock.' });
    } finally {
        client.release();
    }
};

// ---------------------------------------------------------------------------
// PER-ITEM CHECKLIST
// Kitchen marks each order item done. Kitchen, waiter, and admin can check.
// ---------------------------------------------------------------------------
const setOrderItemChecked = async (req, res) => {
    const rawOrderId = req.params.order_id ?? req.params.id;
    const orderId = Number(rawOrderId);
    const itemId = Number(req.params.item_id);
    const body = req.body || {};
    const checked = body.checked === undefined ? true : Boolean(body.checked);
    const checkedBy = req.user?.full_name || req.user?.username || 'Staff';

    if (!Number.isSafeInteger(orderId) || orderId <= 0 ||
        !Number.isSafeInteger(itemId) || itemId <= 0) {
        return res.status(400).json({
            success: false,
            message: 'A valid order_id and item_id are required.'
        });
    }

    try {
        const { rows } = await pool.query(
            `UPDATE order_items oi
                SET is_checked = $1::boolean,
                    checked_at = CASE WHEN $1::boolean THEN CURRENT_TIMESTAMP ELSE NULL END,
                    checked_by = CASE WHEN $1::boolean THEN $2::varchar ELSE NULL END
               FROM orders o
              WHERE oi.id = $3::int
                AND oi.order_id = o.id
                AND o.id = $4::int
          RETURNING oi.id,
                    oi.order_id,
                    COALESCE(oi.is_checked, FALSE) AS is_checked,
                    oi.checked_at,
                    oi.checked_by,
                    o.session_id,
                    o.table_id,
                    o.order_status`,
            [checked, checkedBy, itemId, orderId]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Order item not found for this order.'
            });
        }

        const item = rows[0];

        // Sinasadya na walang socket event dito. Ang checklist UI ay may local
        // optimistic state; ang bawat event kasi ay nag-trigger ng full refresh
        // at nagdudulot ng flicker habang nagki-click ang kitchen. Ang ibang
        // devices ay makakatanggap ng update sa regular poll/silent refresh.
        return res.status(200).json({
            success: true,
            message: item.is_checked ? 'Item marked as done.' : 'Item marked as not done.',
            data: item
        });
    } catch (error) {
        console.error('Update order item checklist error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to update order item checklist.'
        });
    }
};

module.exports = {
    createOrder,
    getOrderById,
    getUnfinishedOrders,
    getTableSessionBill,
    getOrders,
    getCustomerLiveOrders,
    getRecentCustomerOrders,
    getSessionOrder,
    getSessionOrdersSummary,
    updateOrderStatus,
    setOrderItemChecked,
    processOrderPayment,
    getDailySalesReport,
    cancelOrder,
    cancelTableSession,
    requestBill,
    requestOrderBill,
    reopenOrderBill,
    updateItemStock
};
