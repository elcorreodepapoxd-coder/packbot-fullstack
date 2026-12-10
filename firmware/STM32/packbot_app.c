#include "main.h"
#include "packbot_app.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <ctype.h>

/* CubeMX-generated peripheral handles (defined in main.c). */
extern ADC_HandleTypeDef hadc1;
extern SPI_HandleTypeDef hspi2;
extern TIM_HandleTypeDef htim2;
extern TIM_HandleTypeDef htim3;
extern TIM_HandleTypeDef htim4;
extern TIM_HandleTypeDef htim5;
extern UART_HandleTypeDef huart1;
extern UART_HandleTypeDef huart2;

/* -------------------------------------------------------------------------- */
/* PackBot calibration settings                                               */
/* -------------------------------------------------------------------------- */

/* These are starting values for bench testing, not values measured from the
 * physical route. Calibrate all four distances on the assembled robot. */
#define PB_SHELF_APPROACH_CM          12U
#define PB_WITHDRAW_TARGET_CM         22U   /* x: initial withdrawal position */
#define PB_ROUTE_A_TARGET_CM          36U   /* a: OFFICE and BOOKS */
#define PB_ROUTE_B_TARGET_CM          52U   /* b: TOYS and rejection */
#define PB_PICKUP_RETURN_CM           12U   /* d: return-to-pickup position */
#define PB_MOVE_TIMEOUT_MS            25000U
#define PB_CLASSIFY_TIMEOUT_MS        10000U
#define PB_MAX_PACKAGES_PER_SESSION   25U

/* TCRT5000 analogue calibration. Black tape gives a higher ADC value (~700-965)
 * than the floor (~170-250), so PB_LINE_ACTIVE_LOW is 0 and threshold is 550.
 * PB_LINE_MODE_BORDERS=1 treats the two tape strips as lane borders to avoid. */
#define PB_LINE_THRESHOLD             550U
#define PB_LINE_ACTIVE_LOW             0
#define PB_LINE_MODE_BORDERS           1
#define PB_LINE_BASE_FORWARD          2700
#define PB_LINE_BASE_REVERSE          2200
#define PB_LINE_CORRECTION             650

/* Motor B is commonly mounted as a mirror image of motor A. If the wheels do
 * not both move forward with the robot lifted, change these inversion flags. */
#define PB_MOTOR_A_INVERT              1
#define PB_MOTOR_B_INVERT              0

/* Many TCRT5000 digital comparator modules assert LOW on detection. Change to
 * GPIO_PIN_SET if your tray sensor asserts HIGH when a package is present. */
#define PB_TRAY_DETECTED_LEVEL         GPIO_PIN_RESET

/* Servo positions from the design document (timer tick = 1 us). */
#define PB_BODY_LEFT                   525U
#define PB_BODY_CENTER                 1525U
#define PB_BODY_RIGHT                  2485U
#define PB_TRAY_LEFT_DOWN              1180U
#define PB_TRAY_LEFT_UP               1580U
#define PB_TRAY_RIGHT_DOWN             1700U
#define PB_TRAY_RIGHT_UP               1360U
#define PB_BARRIER_DOWN                500U
#define PB_BARRIER_UP                  2500U

/* DFPlayer Mini track numbers. Put the corresponding audio files on the SD
 * card in the order below, or change these values to match your card. */
#define PB_AUDIO_WELCOME               1U
#define PB_AUDIO_WAITING               2U
#define PB_AUDIO_NO_PACKAGE            3U
#define PB_AUDIO_RFID_ERROR            4U
#define PB_AUDIO_OFFICE                5U
#define PB_AUDIO_BOOKS                 6U
#define PB_AUDIO_TOYS                  7U
#define PB_AUDIO_REJECT                8U
#define PB_AUDIO_VOLUME                20U
#define PB_WAITING_AUDIO_ENABLED       0
#define PB_SENSOR_DEBUG_INTERVAL_MS     1000U

#define PB_UART_LINE_MAX               192U
#define PB_RFID_MAX_UID_BYTES          10U
#define PB_RFID_SPI_TIMEOUT_MS         30U

/* -------------------------------------------------------------------------- */
/* Application state                                                          */
/* -------------------------------------------------------------------------- */

typedef enum {
    PB_RESULT_NONE = 0,
    PB_RESULT_OK,
    PB_RESULT_NOT_FOUND,
    PB_RESULT_ERROR
} PB_ResultStatus;

static uint16_t adc_buffer[3] = {0U, 0U, 0U};

static volatile uint8_t uart2_rx_byte = 0U;
static char uart2_rx_line[PB_UART_LINE_MAX];
static volatile uint16_t uart2_rx_pos = 0U;
static volatile uint8_t uart2_line_ready = 0U;

static volatile uint8_t echo_phase = 0U;     /* 0 = wait rising, 1 = wait falling */
static volatile uint8_t echo_done = 0U;
static volatile uint32_t echo_rise_tick = 0U;
static volatile uint32_t echo_pulse_us = 0U;

static uint8_t bench_test_active = 0U;
static uint32_t bench_test_until_ms = 0U;
static uint8_t session_running = 0U;
static uint8_t start_requested = 0U;
static uint8_t abort_requested = 0U;
static uint32_t request_sequence = 0U;
static uint32_t result_request_id = 0U;
static uint8_t result_ready = 0U;
static PB_ResultStatus result_status = PB_RESULT_NONE;
static char result_category[16];
#if !PB_LINE_MODE_BORDERS
static uint8_t last_line_error = 0U;
#endif
static uint32_t last_wait_audio_ms = 0U;
static uint32_t last_battery_report_ms = 0U;
static uint32_t last_sensor_debug_ms = 0U;

/* -------------------------------------------------------------------------- */
/* Small JSON helpers: the UART protocol carries only short, flat JSON lines. */
/* -------------------------------------------------------------------------- */

static const char *pb_json_value(const char *json, const char *key)
{
    static char quoted_key[40];
    const char *p;
    size_t key_len;

    if ((json == NULL) || (key == NULL)) return NULL;
    key_len = strlen(key);
    if (key_len + 3U >= sizeof(quoted_key)) return NULL;

    quoted_key[0] = '"';
    memcpy(&quoted_key[1], key, key_len);
    quoted_key[key_len + 1U] = '"';
    quoted_key[key_len + 2U] = '\0';

    p = strstr(json, quoted_key);
    if (p == NULL) return NULL;
    p += key_len + 2U;
    while ((*p == ' ') || (*p == '\t')) p++;
    if (*p != ':') return NULL;
    p++;
    while ((*p == ' ') || (*p == '\t')) p++;
    return p;
}

static uint8_t pb_json_get_string(const char *json, const char *key,
                                  char *out, size_t out_size)
{
    const char *p = pb_json_value(json, key);
    size_t n = 0U;

    if ((p == NULL) || (out == NULL) || (out_size == 0U) || (*p != '"')) {
        return 0U;
    }
    p++;
    while ((*p != '\0') && (*p != '"') && (n + 1U < out_size)) {
        if (*p == '\\' && p[1] != '\0') p++;
        out[n++] = *p++;
    }
    out[n] = '\0';
    return (*p == '"') ? 1U : 0U;
}

static uint8_t pb_json_get_uint(const char *json, const char *key,
                                uint32_t *value)
{
    const char *p = pb_json_value(json, key);
    char *endptr;
    unsigned long parsed;

    if ((p == NULL) || (value == NULL) || (!isdigit((unsigned char)*p))) {
        return 0U;
    }
    parsed = strtoul(p, &endptr, 10);
    if (endptr == p) return 0U;
    *value = (uint32_t)parsed;
    return 1U;
}

/* -------------------------------------------------------------------------- */
/* UART protocol                                                              */
/* -------------------------------------------------------------------------- */

static void pb_uart_send_json(const char *json)
{
    if (json == NULL) return;
    (void)HAL_UART_Transmit(&huart2, (uint8_t *)json,
                            (uint16_t)strlen(json), 100U);
    (void)HAL_UART_Transmit(&huart2, (uint8_t *)"\n", 1U, 100U);
}

static void pb_send_status(const char *state)
{
    char json[96];
    (void)snprintf(json, sizeof(json),
                   "{\"type\":\"STATUS\",\"state\":\"%s\"}", state);
    pb_uart_send_json(json);
}

static void pb_set_motor_a(int32_t signed_pwm);
static void pb_set_motor_b(int32_t signed_pwm);
static void pb_motors_enable(void);
static void pb_motors_stop(void);

static void pb_process_uart_line(const char *line)
{
    char type[20] = {0};
    char status[20] = {0};
    char category[16] = {0};
    uint32_t req_id = 0U;

    if (!pb_json_get_string(line, "type", type, sizeof(type))) return;

    if (strcmp(type, "START") == 0) {
        start_requested = 1U;
        return;
    }
    if ((strcmp(type, "STOP") == 0) || (strcmp(type, "TEST_STOP") == 0)) {
        if (bench_test_active != 0U) {
            pb_motors_stop();
            bench_test_active = 0U;
            pb_send_status("TEST_STOP");
        }
        if (session_running != 0U) {
            abort_requested = 1U;
        } else if (strcmp(type, "STOP") == 0) {
            start_requested = 0U;
            abort_requested = 0U;
            pb_motors_stop();
            pb_send_status("PROCESS_STOPPED");
        }
        return;
    }
    if (strcmp(type, "TEST_MA") == 0) {
        pb_motors_enable();
        pb_set_motor_a(PB_LINE_BASE_FORWARD);
        pb_set_motor_b(0);
        bench_test_active = 1U;
        bench_test_until_ms = HAL_GetTick() + 3000U;
        pb_send_status("TEST_MA");
        return;
    }
    if (strcmp(type, "TEST_MB") == 0) {
        pb_motors_enable();
        pb_set_motor_a(0);
        pb_set_motor_b(PB_LINE_BASE_FORWARD);
        bench_test_active = 1U;
        bench_test_until_ms = HAL_GetTick() + 3000U;
        pb_send_status("TEST_MB");
        return;
    }
    if (strcmp(type, "TEST_FWD") == 0) {
        pb_motors_enable();
        pb_set_motor_a(PB_LINE_BASE_FORWARD);
        pb_set_motor_b(PB_LINE_BASE_FORWARD);
        bench_test_active = 1U;
        bench_test_until_ms = HAL_GetTick() + 3000U;
        pb_send_status("TEST_FWD");
        return;
    }
    if (strcmp(type, "TEST_REV") == 0) {
        pb_motors_enable();
        pb_set_motor_a(-PB_LINE_BASE_REVERSE);
        pb_set_motor_b(-PB_LINE_BASE_REVERSE);
        bench_test_active = 1U;
        bench_test_until_ms = HAL_GetTick() + 3000U;
        pb_send_status("TEST_REV");
        return;
    }
    if (strcmp(type, "RESULT") == 0) {
        if (!pb_json_get_uint(line, "requestId", &req_id)) return;
        if (!pb_json_get_string(line, "status", status, sizeof(status))) return;

        result_request_id = req_id;
        if (strcmp(status, "OK") == 0) {
            result_status = PB_RESULT_OK;
            if (pb_json_get_string(line, "category", category,
                                   sizeof(category))) {
                (void)strncpy(result_category, category,
                              sizeof(result_category) - 1U);
                result_category[sizeof(result_category) - 1U] = '\0';
            } else {
                result_status = PB_RESULT_ERROR;
                result_category[0] = '\0';
            }
        } else if (strcmp(status, "NOT_FOUND") == 0) {
            result_status = PB_RESULT_NOT_FOUND;
            result_category[0] = '\0';
        } else {
            result_status = PB_RESULT_ERROR;
            result_category[0] = '\0';
        }
        result_ready = 1U;
    }
}

static void pb_service_uart(void)
{
    char local_line[PB_UART_LINE_MAX];
    uint16_t i;
    uint8_t have_line = 0U;

    __disable_irq();
    if (uart2_line_ready != 0U) {
        for (i = 0U; i < PB_UART_LINE_MAX; i++) {
            local_line[i] = uart2_rx_line[i];
            if (uart2_rx_line[i] == '\0') break;
        }
        local_line[PB_UART_LINE_MAX - 1U] = '\0';
        uart2_line_ready = 0U;
        have_line = 1U;
    }
    __enable_irq();

    if (have_line != 0U) pb_process_uart_line(local_line);
}

/* -------------------------------------------------------------------------- */
/* Motor and servo control                                                    */
/* -------------------------------------------------------------------------- */

static int32_t pb_clamp_pwm(int32_t value)
{
    if (value > 4999) return 4999;
    if (value < -4999) return -4999;
    return value;
}

static void pb_set_motor_a(int32_t signed_pwm)
{
    uint8_t forward;
    uint32_t duty;

    signed_pwm = pb_clamp_pwm(signed_pwm);
    forward = (signed_pwm >= 0) ? 1U : 0U;
#if PB_MOTOR_A_INVERT
    forward = (uint8_t)!forward;
#endif
    duty = (uint32_t)((signed_pwm >= 0) ? signed_pwm : -signed_pwm);

    HAL_GPIO_WritePin(AIN1_GPIO_Port, AIN1_Pin,
                     (forward != 0U) ? GPIO_PIN_SET : GPIO_PIN_RESET);
    HAL_GPIO_WritePin(AIN2_GPIO_Port, AIN2_Pin,
                     (forward != 0U) ? GPIO_PIN_RESET : GPIO_PIN_SET);
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_3, duty);
}

static void pb_set_motor_b(int32_t signed_pwm)
{
    uint8_t forward;
    uint32_t duty;

    signed_pwm = pb_clamp_pwm(signed_pwm);
    forward = (signed_pwm >= 0) ? 1U : 0U;
#if PB_MOTOR_B_INVERT
    forward = (uint8_t)!forward;
#endif
    duty = (uint32_t)((signed_pwm >= 0) ? signed_pwm : -signed_pwm);

    HAL_GPIO_WritePin(BIN1_GPIO_Port, BIN1_Pin,
                     (forward != 0U) ? GPIO_PIN_SET : GPIO_PIN_RESET);
    HAL_GPIO_WritePin(BIN2_GPIO_Port, BIN2_Pin,
                     (forward != 0U) ? GPIO_PIN_RESET : GPIO_PIN_SET);
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_4, duty);
}

static void pb_motors_enable(void)
{
    HAL_GPIO_WritePin(STBY_GPIO_Port, STBY_Pin, GPIO_PIN_SET);
}

static void pb_motors_stop(void)
{
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_3, 0U);
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_4, 0U);
    HAL_GPIO_WritePin(STBY_GPIO_Port, STBY_Pin, GPIO_PIN_RESET);
}

static void pb_motors_stop_keep_enabled(void)
{
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_3, 0U);
    __HAL_TIM_SET_COMPARE(&htim3, TIM_CHANNEL_4, 0U);
}

static void pb_set_servos(uint16_t body, uint16_t tray_left,
                          uint16_t tray_right, uint16_t barrier)
{
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_1, body);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_2, tray_left);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_3, tray_right);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_4, barrier);
}

static void pb_safe_pose(void)
{
    pb_set_servos(PB_BODY_CENTER, PB_TRAY_LEFT_UP,
                  PB_TRAY_RIGHT_UP, PB_BARRIER_UP);
}

static uint8_t pb_sensor_detects_line(uint16_t value)
{
#if PB_LINE_ACTIVE_LOW
    return (value < PB_LINE_THRESHOLD) ? 1U : 0U;
#else
    return (value > PB_LINE_THRESHOLD) ? 1U : 0U;
#endif
}

static void pb_line_follow_tick(int8_t travel_direction)
{
    uint8_t left = pb_sensor_detects_line(adc_buffer[0]);
    uint8_t right = pb_sensor_detects_line(adc_buffer[1]);
    int32_t correction = 0;
    int32_t base = (travel_direction >= 0) ?
                   PB_LINE_BASE_FORWARD : PB_LINE_BASE_REVERSE;
    int32_t left_pwm;
    int32_t right_pwm;

#if PB_LINE_MODE_BORDERS
    /* Two black tape strips frame the lane: steer away from whichever border is touched. */
    if ((left != 0U) && (right == 0U)) {
        correction = -PB_LINE_CORRECTION;
    } else if ((right != 0U) && (left == 0U)) {
        correction = PB_LINE_CORRECTION;
    }
#else
    if ((left != 0U) && (right == 0U)) {
        correction = PB_LINE_CORRECTION;
        last_line_error = 1U;
    } else if ((right != 0U) && (left == 0U)) {
        correction = -PB_LINE_CORRECTION;
        last_line_error = 2U;
    } else if ((left == 0U) && (right == 0U)) {
        /* Both sensors off the line: gently continue the last correction. */
        if (last_line_error == 1U) correction = PB_LINE_CORRECTION / 2;
        else if (last_line_error == 2U) correction = -PB_LINE_CORRECTION / 2;
    }
#endif

    /* Steering correction reverses when the robot is travelling backwards. */
    if (travel_direction < 0) correction = -correction;

    left_pwm = base - correction;
    right_pwm = base + correction;
    if (travel_direction < 0) {
        left_pwm = -left_pwm;
        right_pwm = -right_pwm;
    }

    pb_set_motor_a(left_pwm);
    pb_set_motor_b(right_pwm);
}

/* -------------------------------------------------------------------------- */
/* HC-SR04: TIM5 input capture, 1 MHz counter                                 */
/* -------------------------------------------------------------------------- */

static void pb_delay_us(uint32_t us)
{
    uint32_t start;
    uint32_t ticks;

    start = DWT->CYCCNT;
    ticks = us * (SystemCoreClock / 1000000U);
    while ((uint32_t)(DWT->CYCCNT - start) < ticks) {
        __NOP();
    }
}

static uint8_t pb_ultrasonic_read_cm(uint16_t *distance_cm)
{
    uint32_t start_ms;
    uint32_t pulse;

    if (distance_cm == NULL) return 0U;

    __disable_irq();
    echo_done = 0U;
    echo_phase = 0U;
    echo_pulse_us = 0U;
    __HAL_TIM_SET_CAPTUREPOLARITY(&htim5, TIM_CHANNEL_1,
                                  TIM_INPUTCHANNELPOLARITY_RISING);
    __HAL_TIM_SET_COUNTER(&htim5, 0U);
    __enable_irq();

    HAL_GPIO_WritePin(TRIG_GPIO_Port, TRIG_Pin, GPIO_PIN_RESET);
    pb_delay_us(3U);
    HAL_GPIO_WritePin(TRIG_GPIO_Port, TRIG_Pin, GPIO_PIN_SET);
    pb_delay_us(10U);
    HAL_GPIO_WritePin(TRIG_GPIO_Port, TRIG_Pin, GPIO_PIN_RESET);

    start_ms = HAL_GetTick();
    while ((echo_done == 0U) && ((HAL_GetTick() - start_ms) < 35U)) {
        pb_service_uart();
        if (abort_requested != 0U) return 0U;
    }

    if (echo_done == 0U) return 0U;
    pulse = echo_pulse_us;
    *distance_cm = (uint16_t)(pulse / 58U);

    if ((*distance_cm < 2U) || (*distance_cm > 400U)) return 0U;
    return 1U;
}

/* -------------------------------------------------------------------------- */
/* DFPlayer Mini                                                              */
/* -------------------------------------------------------------------------- */

static void pb_dfplayer_command(uint8_t command, uint16_t parameter)
{
    uint8_t packet[10];
    uint16_t checksum;

    packet[0] = 0x7EU;
    packet[1] = 0xFFU;
    packet[2] = 0x06U;
    packet[3] = command;
    packet[4] = 0x00U; /* no ACK requested */
    packet[5] = (uint8_t)(parameter >> 8);
    packet[6] = (uint8_t)(parameter & 0xFFU);

    checksum = (uint16_t)(0U - (packet[1] + packet[2] + packet[3] +
                                packet[4] + packet[5] + packet[6]));
    packet[7] = (uint8_t)(checksum >> 8);
    packet[8] = (uint8_t)(checksum & 0xFFU);
    packet[9] = 0xEFU;

    (void)HAL_UART_Transmit(&huart1, packet, sizeof(packet), 100U);
}

static void pb_audio_play(uint16_t track)
{
    pb_dfplayer_command(0x06U, PB_AUDIO_VOLUME);
    HAL_Delay(40U);
    pb_dfplayer_command(0x03U, track);
}

/* -------------------------------------------------------------------------- */
/* RC522 driver: small polling implementation over CubeMX SPI2                */
/* Supports 4-, 7- and 10-byte UIDs. No third-party STM32 library is required. */
/* -------------------------------------------------------------------------- */

#define RC522_REG_COMMAND       0x01U
#define RC522_REG_COM_IRQ       0x04U
#define RC522_REG_DIV_IRQ       0x05U
#define RC522_REG_ERROR         0x06U
#define RC522_REG_FIFO_DATA     0x09U
#define RC522_REG_FIFO_LEVEL    0x0AU
#define RC522_REG_CONTROL       0x0CU
#define RC522_REG_BIT_FRAMING   0x0DU
#define RC522_REG_MODE          0x11U
#define RC522_REG_TX_CONTROL    0x14U
#define RC522_REG_TX_ASK        0x15U
#define RC522_REG_CRC_RESULT_H  0x21U
#define RC522_REG_CRC_RESULT_L  0x22U
#define RC522_REG_T_MODE        0x2AU
#define RC522_REG_T_PRESCALER   0x2BU
#define RC522_REG_T_RELOAD_H    0x2CU
#define RC522_REG_T_RELOAD_L    0x2DU

#define RC522_CMD_IDLE          0x00U
#define RC522_CMD_CALC_CRC      0x03U
#define RC522_CMD_TRANSCEIVE    0x0CU
#define RC522_CMD_SOFT_RESET    0x0FU

#define RC522_PICC_REQA         0x26U
#define RC522_PICC_WUPA         0x52U
#define RC522_PICC_HLTA         0x50U
#define RC522_PICC_SEL_CL1      0x93U
#define RC522_PICC_SEL_CL2      0x95U
#define RC522_PICC_SEL_CL3      0x97U
#define RC522_PICC_CT           0x88U

static void rc522_select(uint8_t selected)
{
    HAL_GPIO_WritePin(RC522_SDA_GPIO_Port, RC522_SDA_Pin,
                      selected ? GPIO_PIN_RESET : GPIO_PIN_SET);
}

static void rc522_write_reg(uint8_t reg, uint8_t value)
{
    uint8_t tx[2];
    tx[0] = (uint8_t)((reg << 1) & 0x7EU);
    tx[1] = value;
    rc522_select(1U);
    (void)HAL_SPI_Transmit(&hspi2, tx, 2U, 20U);
    rc522_select(0U);
}

static uint8_t rc522_read_reg(uint8_t reg)
{
    uint8_t tx[2];
    uint8_t rx[2] = {0U, 0U};
    tx[0] = (uint8_t)(((reg << 1) & 0x7EU) | 0x80U);
    tx[1] = 0x00U;
    rc522_select(1U);
    (void)HAL_SPI_TransmitReceive(&hspi2, tx, rx, 2U, 20U);
    rc522_select(0U);
    return rx[1];
}

static uint8_t rc522_calculate_crc(const uint8_t *data, uint8_t length,
                                   uint8_t *result_l, uint8_t *result_h)
{
    uint32_t start;
    uint8_t i;

    rc522_write_reg(RC522_REG_COMMAND, RC522_CMD_IDLE);
    rc522_write_reg(RC522_REG_DIV_IRQ, 0x04U);
    rc522_write_reg(RC522_REG_FIFO_LEVEL, 0x80U);
    for (i = 0U; i < length; i++) rc522_write_reg(RC522_REG_FIFO_DATA, data[i]);
    rc522_write_reg(RC522_REG_COMMAND, RC522_CMD_CALC_CRC);

    start = HAL_GetTick();
    while ((rc522_read_reg(RC522_REG_DIV_IRQ) & 0x04U) == 0U) {
        if ((HAL_GetTick() - start) > 20U) return 0U;
    }
    *result_l = rc522_read_reg(RC522_REG_CRC_RESULT_L);
    *result_h = rc522_read_reg(RC522_REG_CRC_RESULT_H);
    return 1U;
}

static uint8_t rc522_transceive(const uint8_t *tx_data, uint8_t tx_length,
                                uint8_t tx_last_bits, uint8_t *rx_data,
                                uint8_t *rx_length, uint8_t *rx_valid_bits)
{
    uint32_t start;
    uint8_t irq = 0U;
    uint8_t error;
    uint8_t fifo_length;
    uint8_t i;

    if ((tx_data == NULL) || (rx_length == NULL)) return 0U;

    rc522_write_reg(RC522_REG_COMMAND, RC522_CMD_IDLE);
    rc522_write_reg(RC522_REG_COM_IRQ, 0x7FU);       /* clear interrupt flags */
    rc522_write_reg(RC522_REG_FIFO_LEVEL, 0x80U);   /* flush FIFO */
    for (i = 0U; i < tx_length; i++) {
        rc522_write_reg(RC522_REG_FIFO_DATA, tx_data[i]);
    }
    rc522_write_reg(RC522_REG_BIT_FRAMING, (uint8_t)(tx_last_bits & 0x07U));
    rc522_write_reg(RC522_REG_COMMAND, RC522_CMD_TRANSCEIVE);
    rc522_write_reg(RC522_REG_BIT_FRAMING,
                    (uint8_t)((tx_last_bits & 0x07U) | 0x80U));

    start = HAL_GetTick();
    do {
        irq = rc522_read_reg(RC522_REG_COM_IRQ);
        if ((irq & 0x30U) != 0U) break;  /* RxIRq or IdleIRq */
        if ((irq & 0x01U) != 0U) return 0U; /* timer IRQ */
    } while ((HAL_GetTick() - start) <= PB_RFID_SPI_TIMEOUT_MS);

    rc522_write_reg(RC522_REG_BIT_FRAMING, (uint8_t)(tx_last_bits & 0x07U));
    if ((irq & 0x30U) == 0U) return 0U;

    error = rc522_read_reg(RC522_REG_ERROR);
    if ((error & 0x1BU) != 0U) return 0U;

    fifo_length = rc522_read_reg(RC522_REG_FIFO_LEVEL);
    if (rx_valid_bits != NULL) {
        *rx_valid_bits = (uint8_t)(rc522_read_reg(RC522_REG_CONTROL) & 0x07U);
    }

    if ((rx_data != NULL) && (fifo_length > 0U)) {
        uint8_t copy_length = fifo_length;
        if (copy_length > *rx_length) copy_length = *rx_length;
        for (i = 0U; i < copy_length; i++) {
            rx_data[i] = rc522_read_reg(RC522_REG_FIFO_DATA);
        }
        *rx_length = copy_length;
    } else {
        *rx_length = fifo_length;
    }
    return 1U;
}

static uint8_t rc522_select_cascade(uint8_t cascade_code,
                                    const uint8_t block[5])
{
    uint8_t buffer[9];
    uint8_t crc_l;
    uint8_t crc_h;
    uint8_t response[3] = {0U, 0U, 0U};
    uint8_t response_length = sizeof(response);

    buffer[0] = cascade_code;
    buffer[1] = 0x70U;
    memcpy(&buffer[2], block, 5U);
    if (!rc522_calculate_crc(buffer, 7U, &crc_l, &crc_h)) return 0U;
    buffer[7] = crc_l;
    buffer[8] = crc_h;

    if (!rc522_transceive(buffer, sizeof(buffer), 0U,
                          response, &response_length, NULL)) return 0U;
    return (response_length >= 1U) ? 1U : 0U;
}

static void rc522_halt_a(void)
{
    uint8_t buffer[4] = {RC522_PICC_HLTA, 0x00U, 0x00U, 0x00U};
    uint8_t crc_l;
    uint8_t crc_h;
    uint8_t response[2];
    uint8_t response_length = sizeof(response);

    if (!rc522_calculate_crc(buffer, 2U, &crc_l, &crc_h)) return;
    buffer[2] = crc_l;
    buffer[3] = crc_h;
    (void)rc522_transceive(buffer, sizeof(buffer), 0U,
                           response, &response_length, NULL);
}

static void rc522_init(void)
{
    HAL_GPIO_WritePin(RC522_SDA_GPIO_Port, RC522_SDA_Pin, GPIO_PIN_SET);
    HAL_GPIO_WritePin(RC522_RST_GPIO_Port, RC522_RST_Pin, GPIO_PIN_SET);
    HAL_Delay(10U);
    HAL_GPIO_WritePin(RC522_RST_GPIO_Port, RC522_RST_Pin, GPIO_PIN_RESET);
    HAL_Delay(5U);
    HAL_GPIO_WritePin(RC522_RST_GPIO_Port, RC522_RST_Pin, GPIO_PIN_SET);
    HAL_Delay(50U);

    rc522_write_reg(RC522_REG_COMMAND, RC522_CMD_SOFT_RESET);
    HAL_Delay(50U);
    rc522_write_reg(RC522_REG_T_MODE, 0x8DU);
    rc522_write_reg(RC522_REG_T_PRESCALER, 0x3EU);
    rc522_write_reg(RC522_REG_T_RELOAD_L, 30U);
    rc522_write_reg(RC522_REG_T_RELOAD_H, 0U);
    rc522_write_reg(RC522_REG_TX_ASK, 0x40U);
    rc522_write_reg(RC522_REG_MODE, 0x3DU);

    /* Enable the antenna drivers. */
    if ((rc522_read_reg(RC522_REG_TX_CONTROL) & 0x03U) != 0x03U) {
        uint8_t value = rc522_read_reg(RC522_REG_TX_CONTROL);
        rc522_write_reg(RC522_REG_TX_CONTROL, (uint8_t)(value | 0x03U));
    }
}

static uint8_t rc522_read_uid(uint8_t *uid, uint8_t *uid_length)
{
    uint8_t request = RC522_PICC_WUPA;
    uint8_t atqa[2] = {0U, 0U};
    uint8_t atqa_length = sizeof(atqa);
    uint8_t cascade_codes[3] = {
        RC522_PICC_SEL_CL1, RC522_PICC_SEL_CL2, RC522_PICC_SEL_CL3
    };
    uint8_t level;
    uint8_t output_length = 0U;

    if ((uid == NULL) || (uid_length == NULL)) return 0U;
    *uid_length = 0U;

    if (!rc522_transceive(&request, 1U, 7U,
                          atqa, &atqa_length, NULL)) return 0U;
    if (atqa_length != 2U) return 0U;

    for (level = 0U; level < 3U; level++) {
        uint8_t anticollision[2] = {cascade_codes[level], 0x20U};
        uint8_t block[5] = {0U, 0U, 0U, 0U, 0U};
        uint8_t block_length = sizeof(block);
        uint8_t i;
        uint8_t cascade_tag;

        if (!rc522_transceive(anticollision, sizeof(anticollision), 0U,
                              block, &block_length, NULL)) return 0U;
        if (block_length != 5U) return 0U;
        if ((uint8_t)(block[0] ^ block[1] ^ block[2] ^ block[3]) != block[4]) {
            return 0U;
        }

        if (!rc522_select_cascade(cascade_codes[level], block)) return 0U;
        cascade_tag = (block[0] == RC522_PICC_CT) ? 1U : 0U;

        if (cascade_tag != 0U) {
            for (i = 1U; i <= 3U; i++) {
                if (output_length < PB_RFID_MAX_UID_BYTES) {
                    uid[output_length++] = block[i];
                }
            }
        } else {
            for (i = 0U; i < 4U; i++) {
                if (output_length < PB_RFID_MAX_UID_BYTES) {
                    uid[output_length++] = block[i];
                }
            }
            break;
        }
    }

    if ((output_length != 4U) && (output_length != 7U) &&
        (output_length != 10U)) return 0U;

    *uid_length = output_length;
    rc522_halt_a();
    return 1U;
}

/* -------------------------------------------------------------------------- */
/* Battery monitoring                                                         */
/* -------------------------------------------------------------------------- */

static float pb_battery_voltage(void)
{
    const float vref = 3.3f;
    const float adc_full_scale = 4095.0f;
    const float divider_ratio = 2.64f;
    return ((float)adc_buffer[2] * vref / adc_full_scale) * divider_ratio;
}

/* -------------------------------------------------------------------------- */
/* Motion helpers                                                             */
/* -------------------------------------------------------------------------- */

static uint8_t pb_move_until_distance(int8_t direction, uint16_t target_cm,
                                      uint32_t timeout_ms)
{
    uint32_t start_ms = HAL_GetTick();
    uint32_t last_measure_ms = start_ms - 100U;
    uint8_t sensor_failures = 0U;
    uint16_t distance_cm = 0U;
    uint8_t reached = 0U;

    pb_motors_enable();

    while ((HAL_GetTick() - start_ms) < timeout_ms) {
        uint32_t now = HAL_GetTick();
        pb_service_uart();

        if (abort_requested != 0U) break;
        pb_line_follow_tick(direction);

        if ((now - last_measure_ms) >= 100U) {
            last_measure_ms = now;
            if (pb_ultrasonic_read_cm(&distance_cm)) {
                sensor_failures = 0U;
                if (((direction > 0) && (distance_cm <= target_cm)) ||
                    ((direction < 0) && (distance_cm >= target_cm))) {
                    reached = 1U;
                    break;
                }
            } else {
                sensor_failures++;
                if (sensor_failures >= 3U) break;
            }
        }
        HAL_Delay(5U);
    }

    pb_motors_stop();
    return (reached != 0U && abort_requested == 0U) ? 1U : 0U;
}

static uint8_t pb_wait_for_classification(uint32_t request_id,
                                          PB_ResultStatus *status,
                                          char *category, size_t category_size)
{
    uint32_t start_ms = HAL_GetTick();

    result_ready = 0U;
    result_status = PB_RESULT_NONE;
    result_request_id = 0U;
    result_category[0] = '\0';

    while ((HAL_GetTick() - start_ms) < PB_CLASSIFY_TIMEOUT_MS) {
        pb_service_uart();
        if (abort_requested != 0U) return 0U;

        if ((result_ready != 0U) && (result_request_id == request_id)) {
            *status = result_status;
            if ((category != NULL) && (category_size > 0U)) {
                (void)strncpy(category, result_category, category_size - 1U);
                category[category_size - 1U] = '\0';
            }
            result_ready = 0U;
            return 1U;
        }
        HAL_Delay(5U);
    }
    return 0U;
}

static void pb_send_classification_request(const char *uid_hex,
                                           uint32_t request_id)
{
    char json[128];
    (void)snprintf(json, sizeof(json),
                   "{\"type\":\"CLASSIFY\",\"requestId\":%lu,\"uid\":\"%s\"}",
                   (unsigned long)request_id, uid_hex);
    pb_uart_send_json(json);
}

static void pb_uid_to_hex(const uint8_t *uid, uint8_t uid_length,
                          char *hex, size_t hex_size)
{
    uint8_t i;
    size_t pos = 0U;
    for (i = 0U; i < uid_length; i++) {
        if (pos + 2U >= hex_size) break;
        (void)snprintf(&hex[pos], hex_size - pos, "%02X", uid[i]);
        pos += 2U;
    }
    if (hex_size > 0U) hex[(pos < hex_size) ? pos : (hex_size - 1U)] = '\0';
}

static void pb_unload_at_destination(uint8_t turn_right)
{
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_1,
                          turn_right ? PB_BODY_RIGHT : PB_BODY_LEFT);
    HAL_Delay(700U);

    /* Lower barrier first, then move both tray servos together. */
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_4, PB_BARRIER_DOWN);
    HAL_Delay(350U);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_2, PB_TRAY_LEFT_DOWN);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_3, PB_TRAY_RIGHT_DOWN);
    HAL_Delay(1100U);

    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_2, PB_TRAY_LEFT_UP);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_3, PB_TRAY_RIGHT_UP);
    HAL_Delay(650U);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_4, PB_BARRIER_UP);
    HAL_Delay(350U);
    __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_1, PB_BODY_CENTER);
    HAL_Delay(700U);
}

/* -------------------------------------------------------------------------- */
/* One automatic sorting session                                              */
/* -------------------------------------------------------------------------- */

static void pb_run_sorting_session(void)
{
    uint8_t package_count = 0U;
    uint8_t session_finished = 0U;
    uint8_t session_fault = 0U;

    session_running = 1U;
    pb_send_status("PROCESS_STARTED");

    while ((session_finished == 0U) &&
           (package_count < PB_MAX_PACKAGES_PER_SESSION)) {
        uint8_t uid[PB_RFID_MAX_UID_BYTES] = {0U};
        uint8_t uid_length = 0U;
        char uid_hex[PB_RFID_MAX_UID_BYTES * 2U + 1U] = {0};
        char category[16] = {0};
        PB_ResultStatus classification = PB_RESULT_ERROR;
        uint8_t is_rejection = 0U;
        uint8_t route_b = 0U;
        uint8_t turn_right = 0U;
        uint16_t route_target = PB_ROUTE_B_TARGET_CM;

        if (abort_requested != 0U) break;

        pb_send_status("APPROACHING_SHELF");
        __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_4, PB_BARRIER_DOWN);
        HAL_Delay(350U);
        if (!pb_move_until_distance(1, PB_SHELF_APPROACH_CM,
                                    PB_MOVE_TIMEOUT_MS)) {
            pb_send_status("ERROR_SHELF_APPROACH");
            if (abort_requested == 0U) session_fault = 1U;
            break;
        }

        pb_send_status("WITHDRAWING_PACKAGE");
        __HAL_TIM_SET_COMPARE(&htim4, TIM_CHANNEL_4, PB_BARRIER_UP);
        HAL_Delay(350U);
        if (!pb_move_until_distance(-1, PB_WITHDRAW_TARGET_CM,
                                    PB_MOVE_TIMEOUT_MS)) {
            pb_send_status("ERROR_WITHDRAWING");
            if (abort_requested == 0U) session_fault = 1U;
            break;
        }

        if (HAL_GPIO_ReadPin(IR_TRAY_GPIO_Port, IR_TRAY_Pin) !=
            PB_TRAY_DETECTED_LEVEL) {
            pb_audio_play(PB_AUDIO_NO_PACKAGE);
            pb_send_status("NO_PACKAGE");
            pb_safe_pose();
            if (!pb_move_until_distance(1, PB_PICKUP_RETURN_CM,
                                        PB_MOVE_TIMEOUT_MS)) {
                if (abort_requested == 0U) session_fault = 1U;
            }
            session_finished = 1U;
            break;
        }

        pb_send_status("READING_RFID");
        if (rc522_read_uid(uid, &uid_length)) {
            pb_uid_to_hex(uid, uid_length, uid_hex, sizeof(uid_hex));
            request_sequence++;
            if (request_sequence == 0U) request_sequence++;
            pb_send_classification_request(uid_hex, request_sequence);
            pb_send_status("WAITING_CLASSIFICATION");

            if (pb_wait_for_classification(request_sequence, &classification,
                                           category, sizeof(category))) {
                if ((classification == PB_RESULT_OK) &&
                    ((strcmp(category, "OFFICE") == 0) ||
                     (strcmp(category, "BOOKS") == 0) ||
                     (strcmp(category, "TOYS") == 0))) {
                    is_rejection = 0U;
                } else {
                    is_rejection = 1U;
                }
            } else {
                is_rejection = 1U; /* timeout or STOP */
            }
        } else {
            pb_audio_play(PB_AUDIO_RFID_ERROR);
            pb_send_status("RFID_NOT_DETECTED");
            is_rejection = 1U;
        }

        if (abort_requested != 0U) break;

        if (is_rejection == 0U) {
            if (strcmp(category, "OFFICE") == 0) {
                pb_audio_play(PB_AUDIO_OFFICE);
                route_target = PB_ROUTE_A_TARGET_CM;
                turn_right = 1U;
                pb_send_status("CLASSIFIED_OFFICE");
            } else if (strcmp(category, "BOOKS") == 0) {
                pb_audio_play(PB_AUDIO_BOOKS);
                route_target = PB_ROUTE_A_TARGET_CM;
                turn_right = 0U;
                pb_send_status("CLASSIFIED_BOOKS");
            } else { /* TOYS */
                pb_audio_play(PB_AUDIO_TOYS);
                route_target = PB_ROUTE_B_TARGET_CM;
                turn_right = 1U;
                pb_send_status("CLASSIFIED_TOYS");
            }
        } else {
            pb_audio_play(PB_AUDIO_REJECT);
            route_target = PB_ROUTE_B_TARGET_CM;
            turn_right = 0U;
            pb_send_status("CLASSIFIED_REJECT");
        }

        route_b = (route_target == PB_ROUTE_B_TARGET_CM) ? 1U : 0U;
        (void)route_b; /* Retained for easy route calibration/debugging. */

        pb_send_status("MOVING_TO_DESTINATION");
        if (!pb_move_until_distance(-1, route_target, PB_MOVE_TIMEOUT_MS)) {
            pb_send_status("ERROR_DESTINATION_MOVE");
            if (abort_requested == 0U) session_fault = 1U;
            break;
        }

        pb_send_status("UNLOADING");
        pb_unload_at_destination(turn_right);
        package_count++;

        if (is_rejection != 0U) pb_send_status("PACKAGE_REJECTED");
        else if (strcmp(category, "OFFICE") == 0) pb_send_status("SORTED_OFFICE");
        else if (strcmp(category, "BOOKS") == 0) pb_send_status("SORTED_BOOKS");
        else pb_send_status("SORTED_TOYS");

        pb_send_status("RETURNING_TO_PICKUP");
        if (!pb_move_until_distance(1, PB_PICKUP_RETURN_CM,
                                    PB_MOVE_TIMEOUT_MS)) {
            pb_send_status("ERROR_RETURNING_TO_PICKUP");
            if (abort_requested == 0U) session_fault = 1U;
            break;
        }

        /* Continue with the next package until the tray sensor reports empty. */
    }

    pb_motors_stop();
    pb_safe_pose();
    session_running = 0U;
    if (abort_requested != 0U) pb_send_status("PROCESS_STOPPED");
    else if (session_fault != 0U) pb_send_status("PROCESS_FAULT");
    else if (package_count >= PB_MAX_PACKAGES_PER_SESSION)
        pb_send_status("MAX_PACKAGE_LIMIT_REACHED");
    else pb_send_status("PROCESS_COMPLETED");
}

/* -------------------------------------------------------------------------- */
/* Public application interface                                               */
/* -------------------------------------------------------------------------- */

void PackBot_Init(void)
{
    /* Enable the Cortex-M DWT cycle counter for microsecond trigger timing. */
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->CYCCNT = 0U;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;

    pb_motors_stop();

    (void)HAL_TIM_PWM_Start(&htim3, TIM_CHANNEL_3);
    (void)HAL_TIM_PWM_Start(&htim3, TIM_CHANNEL_4);
    (void)HAL_TIM_PWM_Start(&htim4, TIM_CHANNEL_1);
    (void)HAL_TIM_PWM_Start(&htim4, TIM_CHANNEL_2);
    (void)HAL_TIM_PWM_Start(&htim4, TIM_CHANNEL_3);
    (void)HAL_TIM_PWM_Start(&htim4, TIM_CHANNEL_4);

    pb_safe_pose();
    HAL_Delay(800U);

    /* Ensure the interrupt lines are enabled. CubeMX must also generate the
     * corresponding IRQ handlers in stm32f4xx_it.c. */
    HAL_NVIC_SetPriority(TIM5_IRQn, 1U, 0U);
    HAL_NVIC_EnableIRQ(TIM5_IRQn);
    HAL_NVIC_SetPriority(USART2_IRQn, 1U, 0U);
    HAL_NVIC_EnableIRQ(USART2_IRQn);

    /* TIM5 runs at 1 MHz. Input capture is switched rising/falling in the ISR. */
    (void)HAL_TIM_IC_Start_IT(&htim5, TIM_CHANNEL_1);

    /* ADC DMA fills [IR_LEFT, IR_RIGHT, BATTERY] on every TIM2 TRGO. */
    if (HAL_ADC_Start_DMA(&hadc1, (uint32_t *)adc_buffer, 3U) != HAL_OK) {
        pb_send_status("ERROR_ADC_DMA_START");
    }
    (void)HAL_TIM_Base_Start(&htim2);

    /* Start newline-delimited USART2 receive from the ESP32. */
    (void)HAL_UART_Receive_IT(&huart2, (uint8_t *)&uart2_rx_byte, 1U);

    rc522_init();
    HAL_Delay(1000U); /* allow DFPlayer Mini time to initialise */
    pb_audio_play(PB_AUDIO_WELCOME);
    pb_send_status("IDLE");
    last_wait_audio_ms = HAL_GetTick();
    last_battery_report_ms = HAL_GetTick();
}

void PackBot_Loop(void)
{
    pb_service_uart();

    if ((HAL_GetTick() - last_battery_report_ms) >= 5000U) {
        char json[96];
        uint16_t millivolts = (uint16_t)(pb_battery_voltage() * 1000.0f);
        last_battery_report_ms = HAL_GetTick();
        (void)snprintf(json, sizeof(json),
                       "{\"type\":\"STATUS\",\"state\":\"BATTERY\",\"voltage\":%u.%02u}",
                       (unsigned int)(millivolts / 1000U),
                       (unsigned int)((millivolts % 1000U) / 10U));
        pb_uart_send_json(json);
    }

    if ((bench_test_active != 0U) &&
        ((int32_t)(HAL_GetTick() - bench_test_until_ms) >= 0)) {
        pb_motors_stop();
        bench_test_active = 0U;
        pb_send_status("TEST_DONE");
    }

    /* Raw IR values are useful for setting PB_LINE_THRESHOLD during bench
     * calibration. This diagnostic is emitted only while the robot is idle. */
    if (((HAL_GetTick() - last_sensor_debug_ms) >= PB_SENSOR_DEBUG_INTERVAL_MS) &&
        (start_requested == 0U)) {
        char json[160];
        uint16_t dist_cm = 0U;
        uint8_t dist_ok = pb_ultrasonic_read_cm(&dist_cm);
        last_sensor_debug_ms = HAL_GetTick();
        (void)snprintf(json, sizeof(json),
                       "{\"type\":\"STATUS\",\"state\":\"SENSOR_DEBUG\",\"irLeft\":%u,\"irRight\":%u,\"tray\":%u,\"distanceCm\":%u}",
                       (unsigned int)adc_buffer[0],
                       (unsigned int)adc_buffer[1],
                       (unsigned int)HAL_GPIO_ReadPin(IR_TRAY_GPIO_Port, IR_TRAY_Pin),
                       (unsigned int)(dist_ok ? dist_cm : 0U));
        pb_uart_send_json(json);
    }

#if PB_WAITING_AUDIO_ENABLED
    if (((HAL_GetTick() - last_wait_audio_ms) >= 10000U) &&
        (start_requested == 0U)) {
        pb_audio_play(PB_AUDIO_WAITING);
        last_wait_audio_ms = HAL_GetTick();
    }
#endif

    if (start_requested != 0U) {
        if (bench_test_active != 0U) {
            pb_motors_stop();
            bench_test_active = 0U;
        }
        start_requested = 0U;
        abort_requested = 0U;
        pb_motors_stop();
        pb_run_sorting_session();
        pb_motors_stop();
        pb_send_status("IDLE");
        last_wait_audio_ms = HAL_GetTick();
    }

    HAL_Delay(2U);
}

/* -------------------------------------------------------------------------- */
/* HAL callbacks                                                              */
/* -------------------------------------------------------------------------- */

void HAL_UART_RxCpltCallback(UART_HandleTypeDef *huart)
{
    if (huart->Instance == USART2) {
        if (uart2_line_ready == 0U) {
            if (uart2_rx_byte == '\n') {
                if (uart2_rx_pos < PB_UART_LINE_MAX) {
                    uart2_rx_line[uart2_rx_pos] = '\0';
                } else {
                    uart2_rx_line[PB_UART_LINE_MAX - 1U] = '\0';
                }
                uart2_line_ready = 1U;
                uart2_rx_pos = 0U;
            } else if (uart2_rx_byte != '\r') {
                if (uart2_rx_pos < (PB_UART_LINE_MAX - 1U)) {
                    uart2_rx_line[uart2_rx_pos++] = (char)uart2_rx_byte;
                } else {
                    uart2_rx_pos = 0U; /* discard an overlong line */
                }
            }
        }
        (void)HAL_UART_Receive_IT(&huart2, (uint8_t *)&uart2_rx_byte, 1U);
    }
}

void HAL_TIM_IC_CaptureCallback(TIM_HandleTypeDef *htim)
{
    if ((htim->Instance == TIM5) && (htim->Channel == HAL_TIM_ACTIVE_CHANNEL_1)) {
        uint32_t captured = HAL_TIM_ReadCapturedValue(htim, TIM_CHANNEL_1);
        if (echo_phase == 0U) {
            echo_rise_tick = captured;
            echo_phase = 1U;
            __HAL_TIM_SET_CAPTUREPOLARITY(htim, TIM_CHANNEL_1,
                                          TIM_INPUTCHANNELPOLARITY_FALLING);
        } else {
            echo_pulse_us = captured - echo_rise_tick; /* unsigned wrap-safe */
            echo_phase = 0U;
            echo_done = 1U;
            __HAL_TIM_SET_CAPTUREPOLARITY(htim, TIM_CHANNEL_1,
                                          TIM_INPUTCHANNELPOLARITY_RISING);
        }
    }
}
